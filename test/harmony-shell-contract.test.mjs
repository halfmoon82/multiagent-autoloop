// 原生鸿蒙独立包名薄 Stage 壳、多控制台保活协议桥、进程内用户态直连通道与两级构建脚本契约测试（RED -> GREEN）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { desktopDevicePath } from '../desktop/src/device-view.mjs';
import { deriveWifiPairKeys, decryptWifiEnvelope, encryptWifiEnvelope } from '../src/wifi-pair.mjs';
import { loadDesignBaseline } from '../src/design-baseline.mjs';
import { validateDesignEvidence } from '../src/design-verify.mjs';
import { collectFiles, scanSensitiveText } from '../scripts/release.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const WORKSPACE_TMP_BASE = path.join(repoRoot, '.harmony-test-tmp');

function makeWorkspaceTempDir(prefix) {
  mkdirSync(WORKSPACE_TMP_BASE, { recursive: true });
  return mkdtempSync(path.join(WORKSPACE_TMP_BASE, prefix));
}

function cleanupWorkspaceTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  try {
    if (existsSync(WORKSPACE_TMP_BASE) && readdirSync(WORKSPACE_TMP_BASE).length === 0) {
      rmSync(WORKSPACE_TMP_BASE, { recursive: true, force: true });
    }
  } catch { /* ignore concurrent cleanup */ }
}

function readRepoText(relPath) {
  return readFileSync(path.join(repoRoot, relPath), 'utf8');
}

// 轻量加载纯逻辑 ArkTS 模块：复用 build-harmony.mjs 编译/宿主模块桩替换后以 ESM 导入执行真实源码
async function importArkTsModule(relPath) {
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const raw = readRepoText(relPath);
  const jsCode = compileArkTsSource(raw, relPath);
  const encoded = Buffer.from(jsCode, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

test('Stage 工程包名与权限禁令：bundleName 为 cool.autoloop.console.hm，零 MICROPHONE / 零 MANAGE_VPN / 零硬编码签名凭据', async () => {
  const { parseJson5 } = await import('../scripts/build-harmony.mjs');
  const appJson = parseJson5(readRepoText('harmony/AppScope/app.json5'));
  assert.equal(appJson?.app?.bundleName, 'cool.autoloop.console.hm');

  const moduleRaw = readRepoText('harmony/entry/src/main/module.json5');
  assert.equal(moduleRaw.includes('ohos.permission.MICROPHONE'), false, '严禁出现 ohos.permission.MICROPHONE');
  assert.equal(moduleRaw.includes('ohos.permission.MANAGE_VPN'), false, '严禁出现 ohos.permission.MANAGE_VPN');

  const moduleJson = parseJson5(moduleRaw);
  const perms = (moduleJson?.module?.requestPermissions || []).map(item => item.name);
  assert.deepEqual(perms, [
    'ohos.permission.INTERNET',
    'ohos.permission.GET_NETWORK_INFO',
    'ohos.permission.ACCESS_BIOMETRIC',
    'ohos.permission.VIBRATE',
  ]);

  const ability = (moduleJson?.module?.abilities || []).find(item => item.name === 'EntryAbility');
  assert.ok(ability, 'EntryAbility 必须声明');
  assert.equal(ability.orientation, 'auto_rotation_restricted');
  assert.deepEqual(ability.supportWindowMode, ['fullscreen', 'split', 'floating']);

  const skills = ability.skills || [];
  const allActions = skills.flatMap(item => item.actions || []);
  const allUris = skills.flatMap(item => item.uris || []);
  assert.ok(allActions.includes('autoloop.intent.OPEN'), '支持 PushKit autoloop.intent.OPEN Want 路由');
  assert.ok(allUris.some(u => u.scheme === 'autoloop' && u.host === 'bind'), '支持 autoloop://bind URI 唤起');

  const buildProfile = parseJson5(readRepoText('harmony/build-profile.json5'));
  assert.deepEqual(buildProfile?.app?.signingConfigs, [], '仓库内 signingConfigs 必须为空，严禁硬编码签名材料');

  const harmonyFiles = [
    'harmony/AppScope/app.json5',
    'harmony/build-profile.json5',
    'harmony/hvigorfile.ts',
    'harmony/entry/src/main/module.json5',
    'harmony/entry/src/main/ets/EntryAbility.ets',
    'harmony/entry/src/main/ets/ConsoleTabPool.ets',
    'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
    'harmony/entry/src/main/ets/HarmonyTunnelClient.ets',
    'harmony/entry/src/main/ets/NativeCapabilities.ets',
    'harmony/entry/src/main/resources/rawfile/shell.html',
    'harmony/entry/src/main/resources/rawfile/shell.css',
    'harmony/entry/src/main/resources/rawfile/shell.mjs',
  ];
  for (const rel of harmonyFiles) {
    assert.equal(existsSync(path.join(repoRoot, rel)), true, `缺少 ${rel}`);
    assert.deepEqual(scanSensitiveText(readRepoText(rel), rel), []);
  }
});

test('NomotoSchemeHandler：路由白名单与 desktopDevicePath 完全一致、拦截 /api/devices 并注入 data-shell=harmony', async () => {
  const scheme = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  assert.equal(typeof scheme.harmonyDevicePath, 'function');

  const routeMatrix = [
    ['GET', '/api/state'],
    ['GET', '/api/projects'],
    ['GET', '/api/rules'],
    ['GET', '/api/dag-runs'],
    ['GET', '/api/dag-runs/dagrun-demo_01'],
    ['GET', '/api/archive'],
    ['GET', '/api/closeouts'],
    ['GET', '/api/session-archives'],
    ['GET', '/api/detours'],
    ['GET', '/api/serial-progress'],
    ['GET', '/api/project-usage'],
    ['GET', '/api/source-audits'],
    ['GET', '/api/scheduling-sessions'],
    ['POST', '/api/scheduling-sessions'],
    ['GET', '/api/session-plugins'],
    ['GET', '/api/session-plugins/scan-local'],
    ['POST', '/api/session-plugins/import-local'],
    ['GET', '/api/session-plugins/mcp-demo.1/panel-frame'],
    ['POST', '/api/session-plugins/mcp-demo.1/panel'],
    ['POST', '/api/session-plugins/mcp-demo.1/call'],
    ['GET', '/api/session-plugins/marketplace'],
    ['POST', '/api/session-plugins/billion-context/install'],
    ['PATCH', '/api/session-plugins/billion-context/settings'],
    ['POST', '/api/session-plugins/billion-context/restart'],
    ['DELETE', '/api/session-plugins/billion-context'],
    ['POST', '/api/scheduling-sessions/s1/compact'],
    ['GET', '/api/session-platforms'],
    ['GET', '/api/session-limit'],
    ['PUT', '/api/session-limit'],
    ['GET', '/api/session-closeout-setting'],
    ['PUT', '/api/session-closeout-setting'],
    ['GET', '/api/dag-plan'],
    ['GET', '/api/dag-preflight'],
    ['GET', '/api/update-check'],
    ['POST', '/api/update-check'],
    ['GET', '/api/hub-update-check'],
    ['POST', '/api/hub-update-check'],
    ['GET', '/api/admin/platform-models'],
    ['PUT', '/api/admin/platform-models'],
    ['POST', '/api/admin/platform-models/probe'],
    ['GET', '/api/admin/platform-models/probe'],
    ['GET', '/api/admin/service-restart'],
    ['POST', '/api/admin/service-restart'],
    ['POST', '/api/dag-runs'],
    ['POST', '/api/dag-runs/dagrun-demo_01/cancel'],
    ['POST', '/api/dag-runs/dagrun-demo_01/slots/1/slot-release'],
    ['POST', '/api/dag-runs/dagrun-demo_01/slot-release'],
    ['POST', '/api/dag-runs/dagrun-demo_01/revive'],
    ['POST', '/api/dag-runs/dagrun-demo_01/reconcile-delivery'],
    ['POST', '/api/scheduling-sessions/s1/mission/reconcile'],
    ['POST', '/api/runs/r1/cancel'],
    ['POST', '/api/projects'],
    ['GET', '/api/projects/candidates'],
    ['POST', '/api/projects/import-candidates'],
    ['POST', '/api/projects/remove'],
    ['POST', '/api/source-audits'],
    ['POST', '/api/source-audits/audit-1/decision'],
    ['POST', '/api/cards/42/answer'],
    ['POST', '/api/cards/42/authorize'],
    ['POST', '/api/cards/42/resolve'],
    ['POST', '/api/cards/42/delegate'],
    ['POST', '/api/rules/rule-1/run'],
    ['POST', '/api/rules/rule-1/pause'],
    ['POST', '/api/rules/rule-1/resume'],
    ['GET', '/api/scheduling-sessions/s1/artifacts'],
    ['GET', '/api/scheduling-sessions/s1/download'],
    ['HEAD', '/api/scheduling-sessions/s1/download'],
    ['GET', '/api/scheduling-sessions/s1/file'],
    ['POST', '/api/scheduling-sessions/s1/continue'],
    ['POST', '/api/scheduling-sessions/s1/close'],
    ['POST', '/api/scheduling-sessions/s1/approve-plan'],
    ['POST', '/api/scheduling-sessions/s1/dispatch-plan'],
    ['POST', '/api/scheduling-sessions/s1/messages'],
    ['POST', '/api/scheduling-sessions/s1/upgrade'],
    ['POST', '/api/scheduling-sessions/s1/design-confirm'],
    ['POST', '/api/scheduling-sessions/s1/design-challenge'],
    ['POST', '/api/scheduling-sessions/s1/permissions/p1'],
    ['POST', '/api/scheduling-sessions/s1/decisions/d1'],
    ['POST', '/api/scheduling-sessions/s1/queue/q1/move'],
    ['POST', '/api/scheduling-sessions/s1/queue/q1/steer'],
    ['POST', '/api/scheduling-sessions/s1/queue/clear'],
    ['PUT', '/api/scheduling-sessions/s1/queue/q1'],
    ['DELETE', '/api/scheduling-sessions/s1/queue/q1'],
    // 硬拦截管理与越界路由
    ['GET', '/api/devices'],
    ['POST', '/api/devices'],
    ['DELETE', '/api/devices/dev-1'],
    ['POST', '/api/devices/pair'],
    ['GET', '/api/state%2f..%2fdevices'],
    ['GET', '/api/state%5cdevices'],
    ['GET', '/api/state%252fdevices'],
    ['GET', '/api/session-plugins/billion-context/install'],
    ['POST', '/api/session-plugins/billion-context/settings'],
    ['PATCH', '/api/session-plugins/marketplace'],
    ['DELETE', '/api/session-plugins/marketplace'],
    ['GET', '/api/scheduling-sessions/s1/compact'],
    ['PUT', '/api/scheduling-sessions/s1/compact'],
    ['POST', '/api/scheduling-sessions/s1/compact/extra'],
    ['POST', '/api/scheduling-sessions/s1%2f..%2fcompact'],
    ['DELETE', '/api/session-plugins/billion-context/extra'],
    ['GET', '/index.html'],
  ];

  for (const [method, pathname] of routeMatrix) {
    assert.equal(
      scheme.harmonyDevicePath(method, pathname),
      desktopDevicePath(method, pathname),
      `路由映射不一致: ${method} ${pathname}`,
    );
  }
  assert.equal(scheme.harmonyDevicePath('GET', '/api/devices'), null);

  // 插件市场 billion-context 与手动 compact：精确映射到 /api/mobile 设备路由（与 src/mobile-write.mjs 同口径）
  const marketplaceExpectations = [
    ['GET', '/api/session-plugins/marketplace', '/api/mobile/session-plugins/marketplace'],
    ['POST', '/api/session-plugins/billion-context/install', '/api/mobile/session-plugins/billion-context/install'],
    ['PATCH', '/api/session-plugins/billion-context/settings', '/api/mobile/session-plugins/billion-context/settings'],
    ['POST', '/api/session-plugins/billion-context/restart', '/api/mobile/session-plugins/billion-context/restart'],
    ['DELETE', '/api/session-plugins/billion-context', '/api/mobile/session-plugins/billion-context'],
    ['POST', '/api/scheduling-sessions/sess-1/compact', '/api/mobile/sessions/sess-1/compact'],
  ];
  for (const [method, pathname, expected] of marketplaceExpectations) {
    assert.equal(scheme.harmonyDevicePath(method, pathname), expected, `插件市场/compact 映射异常: ${method} ${pathname}`);
    assert.equal(desktopDevicePath(method, pathname), expected, `desktop 插件市场/compact 映射异常: ${method} ${pathname}`);
  }

  const forwarded = [];
  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'c-home',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-harmony-01',
    readStaticAsset: rel => (rel === 'index.html' ? '<!doctype html><html lang="zh-CN"><head></head><body></body></html>' : null),
    forwardApi: async (targetPath, init) => {
      forwarded.push({ targetPath, headers: init.headers, method: init.method });
      if (!targetPath.startsWith('/api/mobile/')) {
        return {
          status: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: '应用级 VPN 中转严禁访问非 /api/mobile/* 管理路由', code: 'FORBIDDEN_PATH' }),
        };
      }
      if (targetPath.includes('/preview-ticket')) {
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: 'tkt-hm-1' }) };
      }
      if (targetPath.startsWith('/api/mobile/sessions/s1/download?path=')) {
        const html = '<article>artifact preview</article>';
        const buf = Buffer.from(html, 'utf8');
        return {
          status: 206,
          headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${buf.byteLength - 1}/${buf.byteLength}` },
          body: html,
          bodyBytes: new Uint8Array(buf),
        };
      }
      if (targetPath.endsWith('/panel-frame')) {
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<div>plugin</div>' };
      }
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true }) };
    },
  });

  const htmlRes = await handler({
    url: 'nomoto://console/',
    method: 'GET',
    isMainFrame: true,
    headers: {},
  });
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.body, /data-shell="harmony"/);
  assert.match(htmlRes.body, /data-fold-mode="inner"/);

  const blockedDevices = await handler({
    url: 'nomoto://console/api/devices',
    method: 'GET',
    isMainFrame: false,
    headers: {},
  });
  assert.equal(blockedDevices.status, 403);

  const stateRes = await handler({
    url: 'nomoto://console/api/state?includeFiles=1',
    method: 'GET',
    isMainFrame: false,
    headers: {},
  });
  assert.equal(stateRes.status, 200);
  assert.equal(forwarded[0].targetPath, '/api/mobile/api/state?includeFiles=1');
  assert.equal(forwarded[0].headers['x-device-token'], 'tok-harmony-01');
  assert.equal(forwarded[0].headers['x-console-request'], '1');

  const pluginRes = await handler({
    url: 'nomoto://console/api/session-plugins/mcp-1/panel-frame',
    method: 'GET',
    isMainFrame: false,
    headers: {},
  });
  assert.equal(pluginRes.status, 200);
  assert.match(pluginRes.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.match(pluginRes.headers['content-security-policy'], /connect-src 'none'/);

  const previewRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/preview?path=docs%2Fdemo.html',
    method: 'GET',
    isMainFrame: false,
    headers: {},
  });
  assert.equal(previewRes.status, 200);
  assert.match(previewRes.body, /artifact preview/);
  assert.match(previewRes.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.ok(!forwarded.some((f) => f.targetPath.includes('/mobile/preview')), 'HTML 预览不得再走非 /api/mobile/* 的 /mobile/preview 路径');
});

test('NomotoSchemeHandler：HTML 预览经 preview-ticket 校验后按 1MB 分块走 /api/mobile/.../download，兼容 VPN 严格路由与 20MB 上限', async () => {
  const scheme = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const htmlHead = '<!doctype html><html><body>';
  const htmlTail = '</body></html>';
  const filler = 'x'.repeat(1200 * 1024);
  const fullHtml = Buffer.from(`${htmlHead}${filler}${htmlTail}`, 'utf8');
  const calls = [];
  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'c-vpn',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-vpn-1',
    readStaticAsset: () => null,
    forwardApi: async (targetPath, init) => {
      calls.push({ targetPath, method: init.method, range: init.headers?.range || '' });
      if (!targetPath.startsWith('/api/mobile/')) {
        return {
          status: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: '应用级 VPN 中转严禁访问非 /api/mobile/* 管理路由', code: 'FORBIDDEN_PATH' }),
        };
      }
      if (targetPath.includes('/preview-ticket')) {
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: 'tkt-big-1' }) };
      }
      if (targetPath.startsWith('/api/mobile/sessions/s-big/download?path=')) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(init.headers?.range || ''));
        if (!m) {
          return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: '', bodyBytes: new Uint8Array(fullHtml) };
        }
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), fullHtml.byteLength - 1);
        const slice = fullHtml.subarray(start, end + 1);
        return {
          status: 206,
          headers: {
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${end}/${fullHtml.byteLength}`,
          },
          body: '',
          bodyBytes: new Uint8Array(slice),
        };
      }
      return { status: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'not found' }) };
    },
  });

  // HEAD 只做票据校验，不拉取正文
  const headRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s-big/preview?path=docs%2Fbig.html',
    method: 'HEAD',
    isMainFrame: false,
    headers: { accept: 'text/html' },
  });
  assert.equal(headRes.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].targetPath, /^\/api\/mobile\/sessions\/s-big\/preview-ticket/);

  // GET 按 1MB Range 分两块取回完整 >1MB HTML
  calls.length = 0;
  const getRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s-big/preview?path=docs%2Fbig.html',
    method: 'GET',
    isMainFrame: false,
    headers: { accept: 'text/html' },
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(Buffer.byteLength(getRes.body, 'utf8'), fullHtml.byteLength);
  assert.ok(getRes.body.startsWith(htmlHead) && getRes.body.endsWith(htmlTail));
  assert.equal(calls.length, 3);
  assert.equal(calls[1].range, 'bytes=0-1048575');
  assert.equal(calls[2].range, `bytes=1048576-${fullHtml.byteLength - 1}`);
  assert.ok(calls.every((c) => c.targetPath.startsWith('/api/mobile/')), '所有转发请求都必须留在 /api/mobile/* 下');
});

test('NativeCapabilities：强制校验 isMainFrame && origin === nomoto://console，PushKit 上报 harmony 且解绑 1 秒内断流清凭据', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const tunnelMod = await importArkTsModule('harmony/entry/src/main/ets/HarmonyTunnelClient.ets');

  const tunnel = tunnelMod.createHarmonyTunnelClient({
    getDeviceInstallId: async () => 'hm_contract_fixture',
    fetchImpl: async url => {
      if (String(url).includes('/api/mobile/update-check')) {
        return new Response(JSON.stringify({
          ok: true,
          kind: 'harmony',
          status: 'no-release',
          channel: 'internal',
          currentVersion: '2.3.1',
          hasUpdate: false,
          message: '当前为个人内部分发构建',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  let abortedStreams = 0;
  tunnel.registerPeer({
    consoleId: 'c-studio',
    peerId: 'peer_studio_01',
    origin: 'https://studio.example.com',
    deviceToken: 'secret-token-studio',
  });
  tunnel.trackActiveStream('c-studio', () => { abortedStreams += 1; });

  const pushPayloads = [];
  const backingAssetRows = new Map();
  const mockAssetApi = {
    Tag: { SECRET: 1, ALIAS: 2, ACCESSIBILITY: 3, CONFLICT_RESOLUTION: 4, RETURN_TYPE: 5 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 },
    ConflictResolution: { OVERWRITE: 1 },
    ReturnType: { ALL: 0 },
    async add(attr) {
      const aliasBytes = attr.get(2);
      const secretBytes = attr.get(1);
      backingAssetRows.set(Buffer.from(aliasBytes).toString('utf8'), Uint8Array.from(secretBytes));
    },
    async query(attr) {
      const aliasBytes = attr.get(2);
      const hit = backingAssetRows.get(Buffer.from(aliasBytes).toString('utf8'));
      if (!hit) return [];
      const row = new Map();
      row.set(1, hit);
      return [row];
    },
    async remove(attr) {
      const aliasBytes = attr.get(2);
      backingAssetRows.delete(Buffer.from(aliasBytes).toString('utf8'));
    },
  };

  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: tunnel,
    assetApi: mockAssetApi,
    sendPushRegistration: async (consoleId, payload) => {
      pushPayloads.push({ consoleId, payload });
      return { ok: true, harmonySelfClassification: 'pending' };
    },
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    scanBarcodeImpl: async () => ['autoloop://bind?token=' + 'a'.repeat(64)],
  });

  const untrustedFrames = [
    { isMainFrame: false, origin: 'nomoto://console' },
    { isMainFrame: true, origin: 'null' },
    { isMainFrame: true, origin: 'about:blank' },
    { isMainFrame: true, origin: 'https://evil.example.com' },
    { isMainFrame: false, origin: 'null' },
  ];

  for (const frame of untrustedFrames) {
    await assert.rejects(
      () => bridge.invoke(frame, 'readConsoleCredential', { consoleId: 'c-studio' }),
      /BRIDGE_FORBIDDEN_FRAME/,
    );
    await assert.rejects(
      () => bridge.invoke(frame, 'registerPushToken', { consoleId: 'c-studio', pushToken: 'hm_tok_1' }),
      /BRIDGE_FORBIDDEN_FRAME/,
    );
    await assert.rejects(
      () => bridge.invoke(frame, 'scanQrCode', {}),
      /BRIDGE_FORBIDDEN_FRAME/,
    );
  }

  const mainFrame = { isMainFrame: true, origin: 'nomoto://console' };
  await bridge.invoke(mainFrame, 'storeConsoleCredential', {
    consoleId: 'c-studio',
    deviceToken: 'secret-token-studio',
  });
  assert.equal(await bridge.invoke(mainFrame, 'readConsoleCredential', { consoleId: 'c-studio' }), 'secret-token-studio');

  // 模拟进程重启重建桥接实例：凭据必须从硬件 AssetStoreKit query 持久化恢复，绝非桥内内存 Map
  const restartedBridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: tunnel,
    assetApi: mockAssetApi,
  });
  assert.equal(await restartedBridge.invoke(mainFrame, 'readConsoleCredential', { consoleId: 'c-studio' }), 'secret-token-studio');

  const pushRes = await bridge.invoke(mainFrame, 'registerPushToken', {
    consoleId: 'c-studio',
    pushToken: 'hm_push_v3_token',
  });
  assert.equal(pushPayloads.length, 1);
  assert.deepEqual(pushPayloads[0], {
    consoleId: 'c-studio',
    payload: { token: 'hm_push_v3_token', platform: 'harmony', consoleId: 'c-studio' },
  });
  assert.equal(pushRes.harmonySelfClassification, 'pending');

  const updateRes = await bridge.invoke(mainFrame, 'checkHarmonyUpdate', {
    consoleId: 'c-studio',
    currentVersion: '2.3.1',
  });
  assert.equal(updateRes.kind, 'harmony');
  assert.equal(updateRes.status, 'no-release');

  const t0 = Date.now();
  const revoked = await bridge.invoke(mainFrame, 'revokeConsoleCredential', { consoleId: 'c-studio' });
  const elapsedMs = Date.now() - t0;
  assert.equal(revoked.ok, true);
  assert.ok(elapsedMs < 1000, `解绑断流销毁耗时 ${elapsedMs}ms 必须 < 1000ms`);
  assert.equal(abortedStreams, 1, '解绑必须立即 RST 活跃连接流');
  assert.equal(await bridge.invoke(mainFrame, 'readConsoleCredential', { consoleId: 'c-studio' }), null);
  assert.equal(await restartedBridge.invoke(mainFrame, 'readConsoleCredential', { consoleId: 'c-studio' }), null);
});

test('NativeCapabilities P1-2：默认生物识别必须 fail-closed，且 userAuth / asset / pushService / scanBarcode / picker 均走真实 Kit 调用', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const mainFrame = { isMainFrame: true, origin: 'nomoto://console' };

  // 1) 无真机 Kit 运行时（默认空桩）：必须全部 fail-closed，绝不假装解锁或假装写入成功
  const bareBridge = nativeMod.createNativeCapabilitiesBridge();
  assert.equal(bareBridge.canAccess(), false);
  const defaultAuth = await bareBridge.invoke(mainFrame, 'authenticateBiometric');
  assert.equal(defaultAuth.ok, false, '未接入真实 userAuth 时默认生物识别必须 fail-closed');
  await bareBridge.ready;
  assert.equal(bareBridge.getStartupLockState().enabled, false, 'PRD 默认启动锁关闭');
  assert.equal(bareBridge.canAccess(), true, '默认未开启启动锁时可直接访问，认证动作本身仍 fail-closed');
  await assert.rejects(
    () => bareBridge.invoke(mainFrame, 'storeConsoleCredential', { consoleId: 'c-1', deviceToken: 'tok-1' }),
    /ASSET_STORE_UNAVAILABLE/,
  );
  await assert.rejects(
    () => bareBridge.invoke(mainFrame, 'registerPushToken', { consoleId: 'c-1', pushToken: 'p-1' }),
    /PUSH_TRANSPORT_UNAVAILABLE/,
  );
  const bareScan = await bareBridge.invoke(mainFrame, 'scanQrCode');
  assert.equal(bareScan.ok, false);
  assert.equal(bareScan.error, 'SCAN_KIT_UNAVAILABLE');
  const barePick = await bareBridge.invoke(mainFrame, 'pickQrFromGallery');
  assert.equal(barePick.ok, false);
  assert.equal(barePick.error, 'PHOTO_PICKER_UNAVAILABLE');

  // 2) 接入真实 HarmonyOS Kits 契约形态：逐一核验 userAuth / PushKit / ScanKit / PhotoViewPicker 调用链
  let nextAuthResultCode = 12500001; // 非 SUCCESS 先拒
  const userAuthCalls = [];
  const mockUserAuth = {
    UserAuthType: { FACE: 2, FINGERPRINT: 4 },
    AuthTrustLevel: { ATL3: 30000 },
    UserAuthResultCode: { SUCCESS: 12500000 },
    getUserAuthInstance(authParam, widgetParam) {
      userAuthCalls.push({ authParam, widgetParam });
      let cb = null;
      return {
        on(event, handler) { if (event === 'result') cb = handler; },
        off() { cb = null; },
        start() { cb?.onResult?.({ result: nextAuthResultCode, authType: 2 }); },
      };
    },
  };
  const mockPush = {
    async getToken() { return 'hm_pushkit_v3_device_tok'; },
  };
  const validQr = 'autoloop://bind?route=https%3A%2F%2Fvpn.nomoto.example&peer=p9&token=' + 'c'.repeat(64);
  const mockScanBarcode = {
    async startScanForResult(_ctx, options) {
      assert.ok(Array.isArray(options?.scanTypes));
      return { originalValue: validQr };
    },
  };
  const mockPicker = {
    PhotoViewMIMETypes: { IMAGE_TYPE: 'image/*' },
    createPhotoViewPicker: () => ({
      async select() { return { photoUris: ['file://media/Photo/1/qr.png'] }; },
    }),
  };
  const mockDetectBarcode = {
    async decode(inputImage) {
      assert.equal(inputImage?.uri, 'file://media/Photo/1/qr.png');
      return [{ originalValue: validQr }];
    },
  };
  const sentPush = [];
  const lockKv = new Map([['startupLockEnabled', true]]);
  const kitBridge = nativeMod.createNativeCapabilitiesBridge({
    context: { abilityInfo: { bundleName: 'cool.autoloop.console.hm' } },
    preferencesApi: { open: async () => ({ get: async (k, d) => (lockKv.has(k) ? lockKv.get(k) : d), put: async (k, v) => { lockKv.set(k, v); }, flush: async () => {} }) },
    userAuthApi: mockUserAuth,
    pushApi: mockPush,
    scanBarcodeApi: mockScanBarcode,
    pickerApi: mockPicker,
    detectBarcodeApi: mockDetectBarcode,
    sendPushRegistration: async (consoleId, payload) => {
      sentPush.push({ consoleId, payload });
      return { ok: true, harmonySelfClassification: 'approved' };
    },
  });

  const denied = await kitBridge.invoke(mainFrame, 'authenticateBiometric');
  assert.equal(denied.ok, false);
  assert.equal(kitBridge.canAccess(), false);
  assert.equal(userAuthCalls.length, 1);

  nextAuthResultCode = 12500000;
  const approved = await kitBridge.invoke(mainFrame, 'authenticateBiometric');
  assert.equal(approved.ok, true);
  assert.equal(kitBridge.canAccess(), true);

  const pushReport = await kitBridge.invoke(mainFrame, 'registerPushToken', { consoleId: 'c-kit' });
  assert.equal(pushReport.ok, true);
  assert.deepEqual(sentPush[0], {
    consoleId: 'c-kit',
    payload: { token: 'hm_pushkit_v3_device_tok', platform: 'harmony', consoleId: 'c-kit' },
  });

  const scanned = await kitBridge.invoke(mainFrame, 'scanQrCode');
  assert.equal(scanned.ok, true);
  assert.equal(scanned.bindCode, validQr);

  const picked = await kitBridge.invoke(mainFrame, 'pickQrFromGallery');
  assert.equal(picked.ok, true);
  assert.equal(picked.bindCode, validQr);
});

test('合一顶栏原生路由只接受活跃主框架同源调用和固定动作', async () => {
  const { createNomotoSchemeHandler } = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const actions = [];
  let activeId = 'home';
  const handler = createNomotoSchemeHandler({
    consoleId: 'home', getFoldMode: () => 'inner', canAccess: () => true,
    getDeviceToken: () => 'test-token', getActiveConsoleId: () => activeId,
    readStaticAsset: () => null, forwardApi: async () => { assert.fail('原生顶栏不得向远端转发'); },
    getTopbarState: async () => ({ activeConsoleId: 'home', tabs: [{ consoleId: 'home', title: '家里' }] }),
    performTopbarAction: async (action, id) => { actions.push([action, id]); return true; },
  });
  const request = { url: 'nomoto://console/__harmony_native__/topbar', method: 'POST', isMainFrame: false, headers: { 'x-console-request': '1', origin: 'nomoto://console', referer: 'nomoto://console/' }, body: JSON.stringify({ action: 'state' }) };
  const stateRes = await handler(request);
  assert.equal(stateRes.status, 200);
  assert.equal(JSON.parse(stateRes.body).activeConsoleId, 'home');
  for (const action of ['switch-console', 'add-console', 'downloads', 'notification', 'settings']) {
    assert.equal((await handler({ ...request, body: JSON.stringify({ action, consoleId: action === 'switch-console' ? 'office' : undefined }) })).status, 200);
  }
  assert.deepEqual(actions.map(([action]) => action), ['switch-console', 'add-console', 'downloads', 'notification', 'settings']);
  for (const overrides of [
    { headers: { ...request.headers, referer: 'nomoto://console/api/session-plugins/test/panel-frame' } },
    { headers: { ...request.headers, origin: 'https://other.example' } },
    { headers: {} },
    { body: JSON.stringify({ action: 'execute', script: 'alert(1)' }) },
    { body: JSON.stringify({ action: 'switch-console', consoleId: 'https://other.example' }) },
  ]) assert.ok((await handler({ ...request, ...overrides })).status >= 400);
  activeId = 'office';
  assert.equal((await handler(request)).status, 403);
  assert.equal(actions.length, 5);
});

test('EntryAbility P1-1 端到端接线：loadContent(pages/Index)、注册 window.nomotoHarmonyShell、挂载 ArkWeb 自定义协议与每控制台独立存储分区', async () => {
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  const shellMod = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');

  assert.equal(typeof abilityMod.createHarmonyStageRuntime, 'function', 'EntryAbility 必须导出端到端运行时编排器');

  const backingAssets = new Map();
  const mockAssetApi = {
    Tag: { SECRET: 1, ALIAS: 2, ACCESSIBILITY: 3, CONFLICT_RESOLUTION: 4, RETURN_TYPE: 5 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 },
    ConflictResolution: { OVERWRITE: 1 },
    ReturnType: { ALL: 0 },
    async add(attr) { backingAssets.set(Buffer.from(attr.get(2)).toString('utf8'), Uint8Array.from(attr.get(1))); },
    async query(attr) {
      const hit = backingAssets.get(Buffer.from(attr.get(2)).toString('utf8'));
      if (!hit) return [];
      const row = new Map();
      row.set(1, hit);
      return [row];
    },
    async remove(attr) { backingAssets.delete(Buffer.from(attr.get(2)).toString('utf8')); },
  };

  const customizedSchemes = [];
  const createdControllers = [];
  class FakeWebSchemeHandler {
    constructor() { this.startHandler = null; }
    onRequestStart(fn) { this.startHandler = fn; }
  }
  class FakeWebSchemeHandlerResponse {
    constructor() { this.status = 200; this.headers = {}; this.mimeType = ''; }
    setStatus(code) { this.status = code; }
    setStatusText() {}
    setMimeType(mime) { this.mimeType = mime; }
    setEncoding() {}
    setHeaderByName(k, v) { this.headers[String(k).toLowerCase()] = v; }
  }
  class FakeWebviewController {
    static customizeSchemes(list) { customizedSchemes.push(...list); }
    constructor() {
      this.proxies = new Map();
      this.schemeHandlers = new Map();
      this.scripts = [];
      createdControllers.push(this);
    }
    registerJavaScriptProxy(obj, name, methodList) {
      this.proxies.set(name, { obj, methodList });
    }
    setWebSchemeHandler(scheme, handler) {
      this.schemeHandlers.set(scheme, handler);
    }
    runJavaScript(code) {
      this.scripts.push(code);
      return Promise.resolve('');
    }
  }
  const fakeWebviewApi = {
    customizeSchemes: list => FakeWebviewController.customizeSchemes(list),
    createWebController: () => new FakeWebviewController(),
    createSchemeHandler: () => new FakeWebSchemeHandler(),
    createSchemeResponse: () => new FakeWebSchemeHandlerResponse(),
  };

  const upstreamRequests = [];
  const ability = new abilityMod.EntryAbility();
  ability.context = {
    resourceManager: {
      getRawFileContentSync(relPath) {
        if (relPath === 'console/index.html') {
          return Buffer.from('<!doctype html><html lang="zh-CN"><head></head><body>console</body></html>', 'utf8');
        }
        throw new Error(`ENOENT: ${relPath}`);
      },
    },
  };

  ability.configureRuntimeForTest({
    webviewApi: fakeWebviewApi,
    assetApi: mockAssetApi,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    pairExchangeImpl: async req => ({
      consoleId: 'peer_wifi_lab',
      peerId: 'wifi_lab',
      lanOrigin: `http://${req.host}:${req.tcpPort}`,
      deviceToken: 'tok-wifi-lab',
    }),
    fetchImpl: async (url, init) => {
      const u = String(url);
      upstreamRequests.push({ url: u, headers: init?.headers || {}, method: init?.method || 'GET' });
      if (u.endsWith('/api/mobile/bind')) {
        return new Response(JSON.stringify({
          ok: true,
          deviceToken: 'tok-bound-alpha',
          consoleName: 'Alpha Studio',
          lanOrigin: 'http://192.168.1.20:50761',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/mobile/artifacts?includeFiles=1')) {
        return new Response(JSON.stringify({
          files: [{ name: 'nomoto-harmony-2.3.1-arm64.hap', path: 'hap/nomoto-harmony-2.3.1-arm64.hap', kind: 'file' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/preview-ticket')) {
        return new Response(JSON.stringify({ ticket: 'tkt-e2e-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/api/mobile/sessions/') && u.includes('/download?path=')) {
        const buf = Buffer.from('<main>preview-ok</main>', 'utf8');
        return new Response(buf, {
          status: 206,
          headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${buf.byteLength - 1}/${buf.byteLength}` },
        });
      }
      return new Response(JSON.stringify({ ok: true, url: u }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  ability.onCreate({ action: 'ohos.want.action.home' }, {});
  let loadedPageRoute = '';
  ability.onWindowStageCreate({
    getMainWindowSync: () => ({
      getWindowProperties: () => ({ windowRect: { width: 2584, height: 1828 } }),
      on: () => {},
    }),
    loadContent: (route, cb) => {
      loadedPageRoute = route;
      cb?.(null);
    },
  });

  assert.equal(loadedPageRoute, 'pages/Index', 'EntryAbility 必须加载有效 ArkUI 页面路由 pages/Index');
  const runtime = abilityMod.getActiveHarmonyStageRuntime();
  assert.ok(runtime, 'EntryAbility 必须激活全局 Stage 运行时供 pages/Index 绑定');

  const shellWebCtrl = runtime.getShellWebController();
  runtime.attachShellWebController(shellWebCtrl);
  const proxyEntry = shellWebCtrl.proxies.get('nomotoHarmonyShell');
  assert.ok(proxyEntry?.obj, '必须在顶层壳 WebviewController 注册 window.nomotoHarmonyShell');
  assert.ok(customizedSchemes.some(s => s.schemeName === 'nomoto'), '必须向 ArkWeb 注册 nomoto 自定义协议');

  const shellCtrl = shellMod.createHarmonyShellController({ bridge: proxyEntry.obj });
  const unlockRes = await proxyEntry.obj.authenticateBiometric();
  assert.equal(unlockRes.ok, true);

  // 三合一绑定 ①：粘贴完整备用码 -> 写入硬件 asset -> 打开独立存储保活标签 -> 挂载 nomoto 协议拦截器
  const bindAlpha = await shellCtrl.bindByCode({
    bindCode: 'autoloop://bind?route=https%3A%2F%2Fvpn.nomoto.example&peer=alpha01&fp=fixture&token=' + 'd'.repeat(64),
    deviceName: 'HUAWEI Pura X Max',
    consoleName: '主力机 Alpha',
  });
  assert.equal(bindAlpha.consoleId, 'peer_alpha01');

  // 三合一绑定 ②：同 Wi-Fi 6 位对位码 -> 打开第二个独立存储保活标签
  const bindBeta = await shellCtrl.bindByWifiPin({
    pairCode: '654321',
    deviceName: 'HUAWEI Pura X Max',
  });
  assert.equal(bindBeta.consoleId, 'peer_wifi_lab');

  const alphaTab = runtime.getTabPool().getTabState('peer_alpha01');
  const betaTab = runtime.getTabPool().getTabState('peer_wifi_lab');
  assert.notEqual(alphaTab.partition, betaTab.partition);
  assert.equal(alphaTab.controller.__nomotoPartition, alphaTab.partition, 'storagePartitionForConsole 必须绑定到该控制台 Web 实例');
  assert.ok(alphaTab.controller.schemeHandlers.get('nomoto'), '每个热驻留控制台 Web 实例必须挂载专属 nomoto WebSchemeHandler');

  // 通过真实注册到 ArkWeb 的 WebSchemeHandler.onRequestStart 驱动顶层文档、设备 API 与产物预览
  async function fireArkWebRequest(ctrl, url, isMainFrame = false, payload) {
    const sh = ctrl.schemeHandlers.get('nomoto');
    let capturedResp = null;
    const chunks = [];
    const body = payload && new TextEncoder().encode(JSON.stringify(payload));
    let read = false;
    await sh.startHandler(
      {
        getRequestUrl: () => url,
        getRequestMethod: () => body ? 'POST' : 'GET',
        isMainFrame: () => isMainFrame,
        getHeader: () => body ? [{ headerKey: 'x-console-request', headerValue: '1' }, { headerKey: 'origin', headerValue: 'nomoto://console' }] : [],
        getHttpBodyStream: () => body ? { initialize: async () => {}, isEof: () => read, read: async () => { read = true; return body.buffer; } } : null,
      },
      {
        didReceiveResponse(resp) { capturedResp = resp; },
        didReceiveResponseBody(bytes) { chunks.push(Buffer.from(bytes)); },
        didFinish() {},
      },
    );
    return { status: capturedResp.status, headers: capturedResp.headers, body: Buffer.concat(chunks).toString('utf8') };
  }

  const docRes = await fireArkWebRequest(alphaTab.controller, 'nomoto://console/', true);
  assert.equal(docRes.status, 200);
  assert.match(docRes.body, /data-shell="harmony"/);
  assert.match(docRes.body, new RegExp(`data-storage-partition="${alphaTab.partition}"`));

  const apiRes = await fireArkWebRequest(alphaTab.controller, 'nomoto://console/api/state', false);
  assert.equal(apiRes.status, 200);
  const alphaUpstream = upstreamRequests.find(r => r.url.includes('/api/mobile/api/state'));
  assert.equal(alphaUpstream.headers['x-device-token'], 'tok-bound-alpha');

  const previewRes = await fireArkWebRequest(alphaTab.controller, 'nomoto://console/api/scheduling-sessions/s1/preview?path=a.html', false);
  assert.equal(previewRes.status, 200);
  assert.match(previewRes.body, /preview-ok/);

  const downloadsRes = await shellCtrl.listDownloads('peer_alpha01');
  assert.equal(downloadsRes.files[0].path, 'hap/nomoto-harmony-2.3.1-arm64.hap');

  const topbarUrl = 'nomoto://console/__harmony_native__/topbar';
  const topbarRequest = (tab, action, consoleId) => fireArkWebRequest(tab.controller, topbarUrl, false, { action, consoleId }); // 真机 fetch() 子资源请求 isMainFrame=false
  const topbarRes = await topbarRequest(betaTab, 'state');
  assert.equal(topbarRes.status, 200);
  const topbar = JSON.parse(topbarRes.body);
  assert.equal(topbar.activeConsoleId, betaTab.consoleId);
  assert.deepEqual(topbar.tabs.map(tab => tab.consoleId).sort(), [alphaTab.consoleId, betaTab.consoleId].sort());
  assert.deepEqual(Object.keys(topbar.tabs[0]).sort(), ['consoleId', 'title'], '顶栏状态不暴露凭据或原始连接信息');
  assert.equal((await topbarRequest(betaTab, 'switch-console', 'unknown')).status, 400);
  assert.equal((await topbarRequest(betaTab, 'switch-console', alphaTab.consoleId)).status, 200);
  assert.equal(runtime.getTabPool().getActiveConsoleId(), alphaTab.consoleId);
  assert.equal((await topbarRequest(betaTab, 'settings')).status, 403, '后台保活标签不能打开本机弹层');
  for (const action of ['downloads']) {
    assert.equal((await topbarRequest(alphaTab, action)).status, 200);
    assert.ok(shellWebCtrl.scripts.at(-1).includes(`detail:${JSON.stringify(action)}`));
  }

  // 验证页面状态订阅与冷启动重启恢复：新起 EntryAbility 仅共享硬件 AssetStore，解锁后自动恢复已绑定控制台保活标签与令牌
  await proxyEntry.obj.setDevicePreferences({ startupLockSkip: true });
  assert.equal(runtime.getShellBarHeightVp(), 0, '解锁且有活跃在线标签时网页统一承载 57px 顶栏');
  proxyEntry.obj.setShellOverlayExpanded(true);
  assert.equal(runtime.getShellBarHeightVp(), '100%', '打开绑定/弹窗浮层时壳 Web 扩展为 100%');
  proxyEntry.obj.setShellOverlayExpanded(false);
  assert.equal(runtime.getShellBarHeightVp(), 0);
  assert.equal((await topbarRequest(alphaTab, 'settings')).status, 200);
  assert.equal(runtime.getShellBarHeightVp(), '100%', '设置动作要展开壳');
  assert.equal(proxyEntry.obj.getShellState().pendingSettings, true, '设置动作应等待壳页面就绪');
  proxyEntry.obj.acknowledgeSettings();
  assert.equal(proxyEntry.obj.getShellState().pendingSettings, false);
  proxyEntry.obj.setShellOverlayExpanded(false);
  assert.equal((await topbarRequest(alphaTab, 'add-console')).status, 200);
  assert.equal(runtime.getShellBarHeightVp(), '100%', '原生收到添加动作时应先展开壳，不能依赖尚未就绪的网页');
  assert.equal(proxyEntry.obj.getShellState().pendingAddConsole, true, '动作必须留在原生状态供迟到的网页领取');
  proxyEntry.obj.acknowledgeAddConsole();
  assert.equal(proxyEntry.obj.getShellState().pendingAddConsole, false, '网页领取后不可重复触发');
  proxyEntry.obj.setShellOverlayExpanded(false);

  const coldAbility = new abilityMod.EntryAbility();
  coldAbility.context = ability.context;
  coldAbility.configureRuntimeForTest({
    webviewApi: fakeWebviewApi,
    assetApi: mockAssetApi,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    fetchImpl: async url => new Response(JSON.stringify({ ok: true, url: String(url) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });
  coldAbility.onCreate({ action: 'ohos.want.action.home' }, {});
  const coldRuntime = coldAbility.getRuntime();
  await coldRuntime.getShellBridge().authenticateBiometric();
  const restoredAlpha = coldRuntime.getTabPool().getTabState('peer_alpha01');
  assert.ok(restoredAlpha, '冷启动解锁后必须从硬件 AssetStore 目录自动恢复已绑定控制台标签');
  assert.equal(coldRuntime.getNativeBridge().getCachedDeviceToken('peer_alpha01'), 'tok-bound-alpha');

  // 验证 HarmonyTunnelClient 默认 CryptoArchitectureKit X25519+HKDF-SHA256+AES-256-GCM 与服务端 src/wifi-pair.mjs 100% 互通
  const tunnelMod = await importArkTsModule('harmony/entry/src/main/ets/HarmonyTunnelClient.ets');
  const serverKp = generateKeyPairSync('x25519');
  const serverPubSpkiB64 = serverKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const challengeId = 'chal_hm_crypto_01';
  const expectedPin = '839201';

  const nodeCryptoFramework = {
    CryptoMode: { ENCRYPT_MODE: 0, DECRYPT_MODE: 1 },
    createRandom: () => ({ generateRandomSync: len => ({ data: new Uint8Array(randomBytes(len)) }) }),
    createMd: () => {
      const hash = createHash('sha256');
      return {
        async update({ data }) { hash.update(Buffer.from(data)); },
        async digest() { return { data: new Uint8Array(hash.digest()) }; },
      };
    },
    createAsyKeyGenerator: () => ({
      async generateKeyPair() {
        const kp = generateKeyPairSync('x25519');
        const der = kp.publicKey.export({ type: 'spki', format: 'der' });
        return { pubKey: { getEncoded: () => ({ data: new Uint8Array(der) }) }, priKey: kp.privateKey };
      },
      async convertKey(pubBlob) {
        return { pubKey: createPublicKey({ key: Buffer.from(pubBlob.data), format: 'der', type: 'spki' }) };
      },
    }),
    createKeyAgreement: () => ({
      async generateSecret(priKey, pubKey) {
        return { data: new Uint8Array(diffieHellman({ privateKey: priKey, publicKey: pubKey })) };
      },
    }),
    createKdf: () => ({
      async generateSecret(spec) {
        const derived = hkdfSync('sha256', Buffer.from(spec.key), Buffer.from(spec.salt), Buffer.from(spec.info), spec.keySize);
        return { data: new Uint8Array(derived) };
      },
    }),
    createSymKeyGenerator: () => ({
      async convertKey(blob) { return Buffer.from(blob.data); },
    }),
    createCipher: () => {
      let mode = 0;
      let keyBuf = null;
      let gcmSpec = null;
      return {
        async init(opMode, key, params) { mode = opMode; keyBuf = key; gcmSpec = params; },
        async doFinal({ data }) {
          if (mode === 0) {
            const c = createCipheriv('aes-256-gcm', keyBuf, Buffer.from(gcmSpec.iv.data));
            c.setAAD(Buffer.from(gcmSpec.aad.data));
            const enc = Buffer.concat([c.update(Buffer.from(data)), c.final()]);
            const tag = c.getAuthTag();
            return { data: new Uint8Array(Buffer.concat([enc, tag])) };
          }
          const d = createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(gcmSpec.iv.data));
          d.setAAD(Buffer.from(gcmSpec.aad.data));
          d.setAuthTag(Buffer.from(gcmSpec.authTag.data));
          const dec = Buffer.concat([d.update(Buffer.from(data)), d.final()]);
          return { data: new Uint8Array(dec) };
        },
      };
    },
  };

  const realCryptoTunnel = tunnelMod.createHarmonyTunnelClient({
    getDeviceInstallId: async () => 'hm_crypto_fixture',
    cryptoApi: nodeCryptoFramework,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u === 'http://192.168.1.88:51888/pair/discover') {
        return new Response(JSON.stringify({ challengeId, serverPubKey: serverPubSpkiB64 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u === 'http://192.168.1.88:51888/pair/exchange') {
        const body = JSON.parse(String(init?.body || '{}'));
        const clientPub = createPublicKey({
          key: Buffer.from(body.clientPubKey, 'base64url'),
          format: 'der',
          type: 'spki',
        });
        const shared = diffieHellman({ privateKey: serverKp.privateKey, publicKey: clientPub });
        const { clientKey, serverKey } = deriveWifiPairKeys({
          sharedSecret: shared,
          pairCode: expectedPin,
          challengeId,
          clientPubKey: body.clientPubKey,
          serverPubKey: serverPubSpkiB64,
        });
        const reqPlain = decryptWifiEnvelope(clientKey, body, `req:${challengeId}`);
        assert.equal(reqPlain.platform, 'harmony');
        assert.equal(reqPlain.deviceInstallId, 'hm_crypto_fixture');
        const resEnv = encryptWifiEnvelope(serverKey, {
          consoleId: 'con_real_x25519_peer',
          peerId: 'real_x25519_peer',
          lanOrigin: 'http://192.168.1.88:50761',
          deviceToken: 'tok-real-x25519-gcm',
        }, `res:${challengeId}`);
        return new Response(JSON.stringify(resEnv), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  const pairedPeer = await realCryptoTunnel.pairWithSixDigitCode({
    host: '192.168.1.88',
    tcpPort: 51888,
    pairCode: expectedPin,
    deviceName: 'HUAWEI Pura X Max',
  });
  assert.equal(pairedPeer.consoleId, 'con_real_x25519_peer');
  assert.equal(pairedPeer.deviceToken, 'tok-real-x25519-gcm');
});

test('EntryAbility + ConsoleTabPool + rawfile/shell：600vp 双屏折叠同步、热实例上限 LRU 草稿恢复与单台离线非阻塞隔离', async () => {
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  const poolMod = await importArkTsModule('harmony/entry/src/main/ets/ConsoleTabPool.ets');
  const shellMod = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');

  assert.equal(abilityMod.computeFoldMode(440), 'outer');
  assert.equal(abilityMod.computeFoldMode(599), 'outer');
  assert.equal(abilityMod.computeFoldMode(600), 'inner');
  assert.equal(abilityMod.computeFoldMode(1292), 'inner');

  const openWant = abilityMod.parseOpenWant({
    action: 'autoloop.intent.OPEN',
    parameters: { consoleId: 'c-1', consoleOrigin: 'https://c1.example.com', route: '#sessions', tag: 'todo-1' },
  });
  assert.equal(openWant?.kind, 'open');
  assert.equal(openWant?.consoleId, 'c-1');
  assert.equal(openWant?.route, '#sessions');

  const pool = poolMod.createConsoleTabPool({ maxHotInstances: 4 });
  for (const id of ['c1', 'c2', 'c3', 'c4']) {
    pool.openOrActivateTab({ consoleId: id, title: `Console ${id}` });
    pool.updateTabSnapshot(id, { draftText: `draft-${id}`, scrollY: Number(id.slice(1)) * 100, sessionId: `s-${id}` });
  }
  assert.equal(pool.getHotConsoleIds().length, 4);

  // 打开第 5 个控制台触发最久未访问 c1 冻结驱逐，但保留快照与独立存储分区名
  pool.openOrActivateTab({ consoleId: 'c5', title: 'Console c5' });
  assert.equal(pool.getHotConsoleIds().length, 4);
  assert.equal(pool.getHotConsoleIds().includes('c1'), false);
  assert.notEqual(pool.storagePartitionForConsole('c1'), pool.storagePartitionForConsole('c2'));

  // 单台离线只标记 c2，不影响 c5 与其他在线标签
  pool.setTabOffline('c2', '目标电脑控制台当前离线');
  assert.equal(pool.getTabState('c2')?.offline, true);
  assert.equal(pool.getTabState('c5')?.offline, false);

  // 切回 c1 自动热恢复之前冻结的未发草稿与滚动锚点；切换 outer/inner 折叠态零重连
  const restored = pool.openOrActivateTab({ consoleId: 'c1' });
  assert.equal(restored.snapshot.draftText, 'draft-c1');
  assert.equal(restored.snapshot.scrollY, 100);
  pool.setFoldMode('outer');
  assert.equal(pool.getFoldMode(), 'outer');
  assert.equal(pool.getActiveConsoleId(), 'c1');

  const shellHtml = readRepoText('harmony/entry/src/main/resources/rawfile/shell.html');
  assert.equal(shellHtml.includes('voice-mic'), false, '鸿蒙壳严禁包含自建语音按钮');
  assert.match(shellHtml, /data-keepalive-banner/);
  assert.match(shellHtml, /设备与偏好/);
  assert.equal(typeof shellMod.isValidHarmonyBindInput, 'function');
  assert.equal(shellMod.isValidHarmonyBindInput('autoloop://bind?route=https%3A%2F%2Fvpn.nomoto.example&peer=p1&fp=fixture&token=' + 'b'.repeat(64)), true);
});

test('scripts/build-harmony.mjs：--unsigned-verify 退出码 0 输出 SIGNING_PROFILE_PENDING_DEVICE_UDID，配置真机签名后产出 .hap 与 .sha256', () => {
  const scriptPath = path.join(repoRoot, 'scripts/build-harmony.mjs');
  const tempRoot = makeWorkspaceTempDir('harmony-build-test-');
  try {
    const missingEnvPath = path.join(tempRoot, 'missing-signing.env');
    const unsigned = spawnSync(process.execPath, [scriptPath, '--unsigned-verify', '--signing-env', missingEnvPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(unsigned.status, 0, unsigned.stderr || unsigned.stdout);
    assert.match(unsigned.stdout, /SIGNING_PROFILE_PENDING_DEVICE_UDID/);

    // P2 回归 ①：harmony-signing.env 已存在但使用 Playbook 单引号 heredoc 的 $HOME 且指向缺失文件时，严禁静默降级 exit 0
    const brokenSigningEnv = path.join(tempRoot, 'broken-signing.env');
    writeFileSync(brokenSigningEnv, [
      'HARMONY_PROFILE_P7B=$HOME/.config/autoloop/certs/nonexistent.p7b',
      'HARMONY_STORE_FILE=$HOME/.config/autoloop/certs/nonexistent.p12',
      'HARMONY_CERT_FILE=$HOME/.config/autoloop/certs/nonexistent.cer',
      'HARMONY_KEY_ALIAS=autoloop_hm',
      'HARMONY_STORE_PASSWORD=fixture_store_pass',
      'HARMONY_KEY_PASSWORD=fixture_key_pass',
    ].join('\n'), { mode: 0o600 });
    const brokenRun = spawnSync(process.execPath, [scriptPath, '--signing-env', brokenSigningEnv], {
      cwd: repoRoot,
      env: { ...process.env, HOME: tempRoot },
      encoding: 'utf8',
    });
    assert.notEqual(brokenRun.status, 0, '签名配置存在但不可用时必须显式报错退出，绝不能静默退回 unsigned-verify');

    // P2 + P1-1 回归 ②：Playbook 字面量 $HOME 路径正确展开，且传给 hvigorw 的工作目录具备完整 Stage 资源、pages/Index.ets 与 console 前端静态资源
    const certsDir = path.join(tempRoot, '.config', 'autoloop', 'certs');
    mkdirSync(certsDir, { recursive: true });
    const p7bPath = path.join(certsDir, 'autoloop-hm-debug.p7b');
    const p12Path = path.join(certsDir, 'autoloop-hm.p12');
    const cerPath = path.join(certsDir, 'autoloop-hm.cer');
    const fakeHvigor = path.join(tempRoot, 'fake-hvigorw.mjs');
    const outDir = path.join(tempRoot, 'hap-out');
    writeFileSync(p7bPath, 'fixture-p7b-udid-profile');
    writeFileSync(p12Path, 'fixture-keystore');
    writeFileSync(cerPath, 'fixture-cert');
    writeFileSync(fakeHvigor, [
      `#!${process.execPath}`,
      `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';`,
      `import path from 'node:path';`,
      `const cwd = process.cwd();`,
      `const requiredStagePaths = [`,
      `  'oh-package.json5',`,
      `  'entry/oh-package.json5',`,
      `  'entry/build-profile.json5',`,
      `  'entry/hvigorfile.ts',`,
      `  'AppScope/resources/base/element/string.json',`,
      `  'AppScope/resources/base/media/app_icon.png',`,
      `  'entry/src/main/resources/base/profile/main_pages.json',`,
      `  'entry/src/main/resources/base/element/string.json',`,
      `  'entry/src/main/resources/base/element/color.json',`,
      `  'entry/src/main/resources/base/media/app_icon.png',`,
      `  'entry/src/main/ets/pages/Index.ets',`,
      `  'entry/src/main/resources/rawfile/console/index.html',`,
      `  'entry/src/main/resources/rawfile/console/app.mjs',`,
      `];`,
      `for (const rel of requiredStagePaths) {`,
      `  if (!existsSync(path.join(cwd, rel))) {`,
      `    console.error('MISSING_STAGE_FILE:' + rel);`,
      `    process.exit(2);`,
      `  }`,
      `}`,
      `const iconBuf = readFileSync(path.join(cwd, 'entry/src/main/resources/base/media/app_icon.png'));`,
      `if (iconBuf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {`,
      `  console.error('INVALID_PNG_HEADER');`,
      `  process.exit(3);`,
      `}`,
      `const indexEts = readFileSync(path.join(cwd, 'entry/src/main/ets/pages/Index.ets'), 'utf8');`,
      `if (!indexEts.includes('@Entry') || !indexEts.includes('Web(')) {`,
      `  console.error('INDEX_PAGE_MISSING_WEB');`,
      `  process.exit(4);`,
      `}`,
      `const out = path.join(cwd, 'entry/build/default/outputs/default');`,
      `mkdirSync(out, { recursive: true });`,
      `writeFileSync(path.join(out, 'entry-default-unsigned.hap'), 'FAKE_UNSIGNED_HAP_ARM64_PAYLOAD');`,
    ].join('\n'), { mode: 0o755 });

    // 假 java：模拟 hap-sign-tool sign-app，校验口令与签名材料参数齐全后把 -inFile 内容加上 SIGNED 标记写到 -outFile
    const fakeSignTool = path.join(tempRoot, 'hap-sign-tool.jar');
    const fakeJava = path.join(tempRoot, 'fake-java.mjs');
    writeFileSync(fakeSignTool, 'fixture-jar');
    writeFileSync(fakeJava, [
      `#!${process.execPath}`,
      `import { readFileSync, writeFileSync } from 'node:fs';`,
      `const a = process.argv.slice(2);`,
      `const get = k => a[a.indexOf(k) + 1];`,
      `for (const k of ['-keyAlias', '-appCertFile', '-profileFile', '-keystoreFile', '-keyPwd', '-keystorePwd']) {`,
      `  if (!get(k)) { console.error('MISSING_SIGN_ARG:' + k); process.exit(5); }`,
      `}`,
      `if (get('-profileSigned') !== '1' || get('-mode') !== 'localSign') { console.error('BAD_SIGN_MODE'); process.exit(6); }`,
      `writeFileSync(get('-outFile'), 'SIGNED(' + readFileSync(get('-inFile'), 'utf8') + ')');`,
    ].join('\n'), { mode: 0o755 });

    const signingEnv = path.join(tempRoot, 'harmony-signing.env');
    writeFileSync(signingEnv, [
      `HARMONY_JAVA=${fakeJava}`,
      `HARMONY_SIGN_TOOL=${fakeSignTool}`,
      'HARMONY_PROFILE_P7B=$HOME/.config/autoloop/certs/autoloop-hm-debug.p7b',
      'HARMONY_STORE_FILE=$HOME/.config/autoloop/certs/autoloop-hm.p12',
      'HARMONY_CERT_FILE=$HOME/.config/autoloop/certs/autoloop-hm.cer',
      'HARMONY_KEY_ALIAS=autoloop_hm',
      'HARMONY_STORE_PASSWORD=fixture_store_pass',
      'HARMONY_KEY_PASSWORD=fixture_key_pass',
      `HARMONY_HVIGORW=${fakeHvigor}`,
    ].join('\n'), { mode: 0o600 });

    const signed = spawnSync(process.execPath, [scriptPath, '--signing-env', signingEnv, '--out-dir', outDir], {
      cwd: repoRoot,
      env: { ...process.env, HOME: tempRoot },
      encoding: 'utf8',
    });
    assert.equal(signed.status, 0, signed.stderr || signed.stdout);

    const pkg = JSON.parse(readRepoText('package.json'));
    const hapName = `nomoto-harmony-${pkg.version}-arm64.hap`;
    const hapFile = path.join(outDir, hapName);
    const shaFile = `${hapFile}.sha256`;
    assert.equal(existsSync(hapFile), true, '应产出命名规范的 arm64 .hap');
    assert.equal(existsSync(shaFile), true, '应产出同名 .hap.sha256');
    const expectedSha = createHash('sha256').update(readFileSync(hapFile)).digest('hex');
    assert.equal(readFileSync(shaFile, 'utf8').trim(), `${expectedSha}  ${hapName}`);
    assert.equal(readFileSync(hapFile, 'utf8'), 'SIGNED(FAKE_UNSIGNED_HAP_ARM64_PAYLOAD)', '产物必须是 hvigor 出的未签名包再经 hap-sign-tool 签名，而不是把未签名包直接交付');
  } finally {
    cleanupWorkspaceTempDir(tempRoot);
  }
});

test('设计基线 Surface 3（harmony-app-dmg-full-parity-matrix）主备 verifier 与 Playbook 发布包守门通过', async () => {
  const baseline = loadDesignBaseline({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-18-harmony-pura-x-max/design-manifest.json',
    approvalPath: 'docs/design/2026-12-18-harmony-pura-x-max/design-approval.json',
  });
  assert.equal(baseline.designDigest, '2f5dfc8eb3671075a230f86286d03d7c02ca49d6e2ef52ac2f0abff84ddb8e6a');
  const verifier = await import('../docs/design/2026-12-18-harmony-pura-x-max/verifier.mjs');
  const evidenceDir = makeWorkspaceTempDir('harmony-surface3-ev-');
  try {
    const contract = { surfaceIds: ['harmony-app-dmg-full-parity-matrix'] };
    const payload = {
      worktree: repoRoot,
      evidenceDir,
      designBaseline: baseline,
      contract,
      approvedSamples: [{
        surfaceId: 'harmony-app-dmg-full-parity-matrix',
        path: path.join(repoRoot, 'docs/2026-12-18-harmony-pura-x-max-design.html'),
      }],
    };
    const evidence = await verifier.verify(payload);
    assert.equal(evidence.ok, true, JSON.stringify(evidence.checks));
    const validated = validateDesignEvidence({
      evidence,
      designBaseline: baseline,
      contract,
      nodeId: 'harmony-stage-shell-and-multiconsole-bridge',
      evidenceDir,
    });
    assert.equal(validated.captures.length, 8);
  } finally {
    cleanupWorkspaceTempDir(evidenceDir);
  }

  const playbook = readRepoText('docs/install/playbook.md');
  assert.match(playbook, /cool\.autoloop\.console\.hm/);
  assert.match(playbook, /--unsigned-verify/);
  assert.match(playbook, /SIGNING_PROFILE_PENDING_DEVICE_UDID/);
  const shipped = new Set(collectFiles(repoRoot).map(f => f.rel));
  assert.ok(shipped.has('scripts/build-harmony.mjs'));
  assert.ok(shipped.has('docs/install/playbook.md'));
});

test('ArkTS 严格编译子集守门：所有 .ets 与合成 pages/Index.ets 零 unknown/any/spread/globalThis/typeof 类型查询/匿名对象类型，且拦截器能精准拒收违规语法', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  assert.equal(typeof buildMod.verifyArkTsStrictSubset, 'function', 'build-harmony.mjs 必须导出 verifyArkTsStrictSubset 严格子集校验器');

  const etsFiles = [
    'harmony/entry/src/main/ets/EntryAbility.ets',
    'harmony/entry/src/main/ets/ConsoleTabPool.ets',
    'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
    'harmony/entry/src/main/ets/HarmonyTunnelClient.ets',
    'harmony/entry/src/main/ets/NativeCapabilities.ets',
  ];
  for (const rel of etsFiles) {
    assert.doesNotThrow(
      () => buildMod.verifyArkTsStrictSubset(readRepoText(rel), rel),
      `${rel} 必须符合 HarmonyOS NEXT ArkTS 严格子集`,
    );
  }

  const stageDir = makeWorkspaceTempDir('harmony-arkts-strict-stage-');
  try {
    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir });
    const indexEts = readFileSync(path.join(stageDir, 'entry/src/main/ets/pages/Index.ets'), 'utf8');
    assert.doesNotThrow(
      () => buildMod.verifyArkTsStrictSubset(indexEts, 'entry/src/main/ets/pages/Index.ets'),
      '合成 pages/Index.ets 必须符合 ArkTS 严格子集',
    );
  } finally {
    cleanupWorkspaceTempDir(stageDir);
  }

  const forbiddenSnippets = [
    ['arkts-no-any-unknown (unknown)', 'export function bad(x: unknown): string { return String(x); }'],
    ['arkts-no-any-unknown (any)', 'export function bad(x: any): string { return String(x); }'],
    ['arkts-no-spread (object spread)', 'export function bad(a: Foo): Foo { return { ...a }; }'],
    ['arkts-no-spread (array spread)', 'export function bad(m: Map<string, string>): string[] { return [...m.keys()]; }'],
    ['arkts-no-globalthis', 'export const g = globalThis;'],
    ['arkts-no-browser-globals (fetch/Response)', 'export type F = typeof fetch;'],
    ['arkts-no-utility-types (ReturnType)', 'export type R = ReturnType<() => string>;'],
    ['arkts-no-utility-types (Parameters)', 'export type P = Parameters<(a: string) => void>;'],
    ['arkts-no-utility-types (Partial)', 'export function bad(p: Partial<Foo>): void {}'],
    ['arkts-no-destruct-decls', 'export function bad(u: Foo): string { const { name } = u; return name; }'],
    ['arkts-no-obj-literals-as-types', 'export function bad(opts: { host: string; port?: number }): void {}'],
    ['arkts-no-ctor-signatures-types', 'export interface BadApi { Ctor?: new () => Foo; }'],
    ['arkts-no-as-const', 'export const C = { A: 1 } as const;'],
    ['arkts-no-nested-funcs (真机 hvigor 编译拒收)', 'export function outer(): number {\n  function inner(): number { return 1; }\n  return inner();\n}'],
    ['arkts-no-nested-funcs (async)', 'export function outer(): void {\n  async function inner(): Promise<void> {}\n}'],
  ];
  for (const [label, code] of forbiddenSnippets) {
    assert.throws(
      () => buildMod.verifyArkTsStrictSubset(code, `fixture-${label}.ets`),
      /ArkTS 严格模式禁止/,
      `应当拦截违规语法: ${label}`,
    );
  }
});

test('shell.css 必须有全局 [hidden] 兜底，否则带 display 的弹层/徽标会盖掉 hidden 属性（真机：启动后设备与偏好面板永远盖住页面）', () => {
  const css = readRepoText('harmony/entry/src/main/resources/rawfile/shell.css');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/, '缺少 [hidden]{display:none !important}');
  const html = readRepoText('harmony/entry/src/main/resources/rawfile/shell.html');
  const hiddenIds = [...html.matchAll(/<(?:aside|section|div|button|span)\b[^>]*\bid="([^"]+)"[^>]*\bhidden\b/g)].map(m => m[1]);
  assert.ok(hiddenIds.includes('downloads-popup') && hiddenIds.includes('device-prefs-panel'), '两个弹层默认应带 hidden');
});

test('shell.mjs：原生桥晚于脚本注入（ArkWeb 真机时序）时仍会挂载事件，超时则给出可见错误而不是静默死页', async () => {
  const src = readRepoText('harmony/entry/src/main/resources/rawfile/shell.mjs');
  assert.match(src, /mountWhenBridgeReady\(\);\s*$/, '入口必须是等桥就绪再挂载，而不是脚本加载瞬间只检查一次');
  assert.doesNotMatch(src, /\n\s*mountHarmonyShellDom\(\);\s*$/, '不得在模块顶层直接同步挂载（桥此时还没注入）');

  const listeners = [];
  const statusEl = { textContent: '' };
  const makeEl = id => ({ id, hidden: false, textContent: '', dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener: (t) => listeners.push(`${id}:${t}`), setAttribute() {}, appendChild() {}, replaceChildren() {}, append() {}, querySelector: () => null, querySelectorAll: () => [], value: '' });
  const els = new Map();
  const timers = [];
  const fakeDoc = { getElementById: id => (id === 'bind-status' ? statusEl : (els.get(id) || els.set(id, makeEl(id)).get(id))), documentElement: { dataset: {} }, createElement: () => makeEl('x'), querySelector: () => null, querySelectorAll: () => [] };
  const fakeWin = { innerWidth: 1264, addEventListener() {}, setTimeout: (fn) => { timers.push(fn); return timers.length; } };
  const prev = { document: globalThis.document, window: globalThis.window, setTimeout: globalThis.setTimeout };
  globalThis.document = fakeDoc;
  globalThis.window = fakeWin;
  globalThis.setTimeout = fn => { timers.push(fn); return timers.length; };
  try {
    // 桥还没注入：加载脚本不得抛错，也不得提前挂载
    await import(`../harmony/entry/src/main/resources/rawfile/shell.mjs?bridge-late=${Date.now()}`);
    assert.equal(listeners.length, 0, '桥未就绪时不应挂载事件');
    assert.ok(timers.length >= 1, '应当排队等待桥就绪');
    // 桥晚到：再次轮询时必须挂上按钮事件
    const state = { startupReady: true, unlocked: true, startupGuideNeeded: false, activeConsoleId: 'peer_1', tabs: [{ consoleId: 'peer_1', title: 'Test' }], pendingAddConsole: true };
    fakeWin.nomotoHarmonyShell = new Proxy({ getShellState: () => state, acknowledgeAddConsole: () => { state.pendingAddConsole = false; } }, { get: (target, key) => target[key] || (() => null) });
    timers.shift()();
    assert.ok(listeners.some(l => l.startsWith('btn-wifi-bind:click')), '桥就绪后「6 位码一键绑定」必须有 click 处理');
    assert.equal(els.get('view-bind-console').hidden, false, '桥就绪后应展示之前请求的添加页');
    assert.equal(state.pendingAddConsole, false, '处理完成后确认动作');
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.setTimeout = prev.setTimeout;
  }
});

test('设置动作在桥晚到后打开现有面板并只消费一次', async () => {
  const els = new Map();
  const makeEl = () => {
    const handlers = {};
    return { hidden: true, textContent: '', dataset: {}, value: '', classList: { add() {}, remove() {}, toggle() {} },
      addEventListener: (name, fn) => { handlers[name] = fn; }, click: () => handlers.click?.(),
      setAttribute() {}, appendChild() {}, replaceChildren() {}, append() {}, querySelector: () => null, querySelectorAll: () => [] };
  };
  const state = { startupReady: true, unlocked: true, startupGuideNeeded: false, activeConsoleId: 'peer_1', tabs: [{ consoleId: 'peer_1', title: 'Test' }], pendingSettings: true };
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: id => els.get(id) || els.set(id, makeEl()).get(id), documentElement: { dataset: {} }, createElement: makeEl };
  globalThis.window = { innerWidth: 400, addEventListener() {}, nomotoHarmonyShell: new Proxy({ getShellState: () => state, acknowledgeSettings: () => { state.pendingSettings = false; } }, { get: (target, key) => target[key] || (() => null) }) };
  try {
    const shell = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');
    shell.mountHarmonyShellDom();
    assert.equal(els.get('device-prefs-panel').hidden, false);
    assert.equal(state.pendingSettings, false);
  } finally {
    globalThis.document = previous.document;
    globalThis.window = previous.window;
  }
});

test('暂存工程：shell.html 必须引用普通脚本 shell.js（ArkWeb 的 resource:// 页面拒绝加载 module 脚本，真机上整页按钮因此全部失效）', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const stageDir = path.join(repoRoot, `.harmony-stage-classic-${process.pid}`);
  try {
    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir });
    const raw = path.join(stageDir, 'entry/src/main/resources/rawfile');
    const html = readFileSync(path.join(raw, 'shell.html'), 'utf8');
    assert.doesNotMatch(html, /type="module"/, '暂存页面不得再引用 module 脚本');
    assert.match(html, /<script src="\.\/shell\.js" defer><\/script>/);
    const js = readFileSync(path.join(raw, 'shell.js'), 'utf8');
    assert.doesNotMatch(js, /^\s*(?:export|import)\s/m, '普通脚本里不能有 import/export');
    // 作为普通脚本解析通过（module 才允许的语法会在这里报错）
    new vm.Script(js, { filename: 'shell.js' });
    // 仓库内的源文件保持 ESM，单测与浏览器预览继续按模块加载
    assert.match(readRepoText('harmony/entry/src/main/resources/rawfile/shell.html'), /type="module" src="\.\/shell\.mjs"/);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
});

test('品牌图标：鸿蒙应用图标必须是 NoMoTo 真 logo（icon.svg 内嵌 PNG），控制台顶栏 /mobile/icon.svg 必须随包带上', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const brand = buildMod.loadBrandIconPng(repoRoot);
  assert.equal(brand.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.ok(brand.length > 2000, '真 logo 远大于 16x16 纯色占位图');
  const placeholder = buildMod.buildDeterministicAppIconPng();
  assert.notDeepEqual(brand, placeholder);
  const stageDir = path.join(repoRoot, `.harmony-stage-icon-${process.pid}`);
  try {
    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir });
    assert.deepEqual(readFileSync(path.join(stageDir, 'AppScope/resources/base/media/app_icon.png')), brand, 'AppScope 图标应为真 logo');
    assert.deepEqual(readFileSync(path.join(stageDir, 'entry/src/main/resources/base/media/app_icon.png')), brand, '入口模块图标应为真 logo');
    assert.equal(existsSync(path.join(stageDir, 'entry/src/main/resources/rawfile/console/mobile/icon.svg')), true, '控制台顶栏 logo（/mobile/icon.svg）必须随包');
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
});

test('shell.mjs：原生状态变化要能反映到壳页面（定期比对状态签名后重绘），否则界面停在过期状态', () => {
  const src = readRepoText('harmony/entry/src/main/resources/rawfile/shell.mjs');
  assert.match(src, /window\.setInterval\(syncShellState,\s*\d+\)/, '缺少壳状态同步定时器');
  assert.match(src, /JSON\.stringify\(ctrl\.getShellState\(\)\)/, '应按状态签名比对，变化才重绘');
});

test('版本号：暂存工程的 app.json5 与客户端更新检查默认版本必须跟随 package.json（真机曾 2.4.0 自报 2.3.1）', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const pkg = JSON.parse(readRepoText('package.json'));
  const [maj, min, pat] = pkg.version.split('.').map(Number);
  const stageDir = path.join(repoRoot, `.harmony-stage-version-${process.pid}`);
  try {
    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir });
    const app = readFileSync(path.join(stageDir, 'AppScope/app.json5'), 'utf8');
    assert.match(app, new RegExp(`"versionName":\\s*"${pkg.version.replaceAll('.', '\\.')}"`));
    assert.match(app, new RegExp(`"versionCode":\\s*${maj * 10000 + min * 100 + pat}\\b`));
    const ets = readFileSync(path.join(stageDir, 'entry/src/main/ets/NativeCapabilities.ets'), 'utf8');
    assert.ok(ets.includes(`export const HARMONY_APP_VERSION = '${pkg.version}';`), '更新检查默认版本应等于 package.json 版本');
    assert.doesNotMatch(ets, /currentVersion \?\? '2\.3\.1'/, '不得再写死版本字面量');
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
});

test('生物识别门禁：认证类型必须带锁屏密码兜底（真机：仅面容+指纹被系统拒绝 only face+finger not support，门禁永远打不开）', () => {
  const src = readRepoText('harmony/entry/src/main/ets/NativeCapabilities.ets');
  assert.match(src, /authType:\s*\[userAuth\.UserAuthType\.FACE,\s*userAuth\.UserAuthType\.FINGERPRINT,\s*userAuth\.UserAuthType\.PIN\]/, '原生认证参数必须含 PIN');
  assert.match(src, /authType:\s*\[faceType,\s*fingerType,\s*pinType\]/, '注入式认证参数必须含 PIN');
  assert.doesNotMatch(src, /authType:\s*\[(?:userAuth\.UserAuthType\.FACE,\s*userAuth\.UserAuthType\.FINGERPRINT|faceType,\s*fingerType)\]/, '不得再用仅面容+指纹的组合');
});

test('控制台前端依赖必须随包带齐：app.mjs 从 /mobile/src/** 导入，漏任何一个都会让整个脚本不执行、所有按钮失效（真机「什么都点不了」的根因）', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const stageDir = path.join(repoRoot, `.harmony-stage-deps-${process.pid}`);
  try {
    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir });
    const consoleDir = path.join(stageDir, 'entry/src/main/resources/rawfile/console');
    // 独立复核：从暂存产物里重新扫描所有本地引用，逐个确认文件真的存在（不依赖爬取器自己的结论）
    const queue = ['/index.html'];
    const seen = new Set();
    const missing = [];
    while (queue.length) {
      const u = queue.shift();
      if (seen.has(u)) continue;
      seen.add(u);
      const ext = path.extname(u).toLowerCase();
      if (!['.html', '.mjs', '.css'].includes(ext)) continue;
      const f = path.join(consoleDir, u.slice(1));
      if (!existsSync(f)) { missing.push(u); continue; }
      for (const ref of buildMod.listLocalReferences(readFileSync(f, 'utf8'), ext)) {
        queue.push((ref.startsWith('/') ? ref : path.posix.normalize(path.posix.join(path.posix.dirname(u), ref))).replace(/[?#].*$/, ''));
      }
    }
    assert.deepEqual(missing, [], `暂存包缺少控制台依赖: ${missing.join(', ')}`);
    for (const must of ['mobile/src/core/billing.mjs', 'mobile/src/core/admin.mjs', 'mobile/src/features/passphrase/index.mjs']) {
      assert.equal(existsSync(path.join(consoleDir, must)), true, `必须带上 ${must}`);
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
  // 仓库里任何一个依赖丢失，打包必须直接失败而不是静默漏文件
  assert.throws(() => buildMod.bundleConsoleDependencies({ repoRoot: path.join(repoRoot, 'docs'), consoleDir: path.join(repoRoot, `.harmony-stage-deps-neg-${process.pid}`) }), /找不到|ENOENT/);
});

test('鸿蒙绑定码在 WebView 没有 URL 解析器时仍可接受完整官方通道格式', async () => {
  const shell = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');
  const token = 'a'.repeat(64);
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.westatement.cn&peer=peer_test&fp=fingerprint&token=${token}`;
  const loopbackRelay = `autoloop://bind?route=http%3A%2F%2F127.0.0.1%3A45678&peer=peer_test&fp=fingerprint&token=${token}`;
  const original = globalThis.URL;
  try {
    globalThis.URL = undefined;
    assert.equal(shell.isValidHarmonyBindInput(code), true);
    assert.equal(shell.isValidHarmonyBindInput(loopbackRelay), true);
    assert.equal(shell.isValidHarmonyBindInput(`https://example.com/mobile/#bind=${token}`), true);
    assert.equal(shell.isValidHarmonyBindInput(`${code}&token=${'b'.repeat(64)}`), false);
    assert.equal(shell.isValidHarmonyBindInput(code.replace('fp=fingerprint', 'fp=bad%0Aheader')), false);
    assert.equal(shell.isValidHarmonyBindInput(`autoloop://bind?route=http%3A%2F%2Frelay.example.com&peer=peer_test&fp=fingerprint&token=${token}`), false);
    assert.equal(shell.isValidHarmonyBindInput(`autoloop://bind?route=https%3A%2F%2Frelay.example.com%3A0&peer=peer_test&fp=fingerprint&token=${token}`), false);
    assert.equal(shell.isValidHarmonyBindInput(`autoloop://bind?route=https%3A%2F%2Frelay.example.com%3A65536&peer=peer_test&fp=fingerprint&token=${token}`), false);
    assert.equal(shell.isValidHarmonyBindInput(`${code}#frag`), false);
  } finally {
    globalThis.URL = original;
  }
});

test('鸿蒙自有域名绑定码从服务端生成后原样交给原生桥', async () => {
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const shell = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');
  const store = createDeviceStore();
  const bindings = [
    'https://console.example.com:50761',
    'https://[2001:db8::1]:50761',
    'http://localhost:50761',
    'http://127.0.0.1:50761',
    'http://[::1]:50761',
  ].map(origin => store.createBinding('fixture', { origin }));
  const calls = [];
  const ctrl = shell.createHarmonyShellController({ bridge: { bindConsole: async input => { calls.push(input); return { ok: true }; } } });
  for (const urlAvailable of [true, false]) {
    const original = globalThis.URL;
    try {
      if (!urlAvailable) globalThis.URL = undefined;
      for (const binding of bindings) {
        assert.equal(shell.isValidHarmonyBindInput(binding.qrPayload), true);
        assert.deepEqual(await ctrl.bindByCode({ bindCode: binding.backupCode, deviceName: 'fixture' }), { ok: true });
        assert.equal(calls.at(-1).bindCode, binding.qrPayload);
      }
    } finally {
      globalThis.URL = original;
    }
  }
});

test('鸿蒙自有域名绑定继续拒绝不完整或夹带身份与参数的码', async () => {
  const shell = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');
  const token = 'a'.repeat(64);
  const invalid = [
    token,
    `autoloop://bind?token=${token}`,
    `http://console.example.com/mobile/#bind=${token}`,
    `https://user:pass@console.example.com/mobile/#bind=${token}`,
    `https://console.example.com:0/mobile/#bind=${token}`,
    `https://console.example.com:65536/mobile/#bind=${token}`,
    `https://console.example.com/other/#bind=${token}`,
    `https://console.example.com/mobile/?extra=1#bind=${token}`,
    `https://console.example.com/mobile/#bind=${token}&extra=1`,
    `https://console.example.com/mobile/#bind=${token.slice(1)}`,
    `https://console.example.com\\evil/mobile/#bind=${token}`,
    `https://console.example.com\u0000/mobile/#bind=${token}`,
  ];
  for (const urlAvailable of [true, false]) {
    const original = globalThis.URL;
    try {
      if (!urlAvailable) globalThis.URL = undefined;
      const ctrl = shell.createHarmonyShellController({ bridge: { bindConsole() { assert.fail('invalid code reached native bridge'); } } });
      for (const bindCode of invalid) {
        assert.equal(shell.isValidHarmonyBindInput(bindCode), false);
        await assert.rejects(ctrl.bindByCode({ bindCode }), /绑定码格式无效/);
      }
    } finally {
      globalThis.URL = original;
    }
  }
});

test('鸿蒙绑定页切换连接方式，扫码、选图识码、六位码交互及错误脱敏', async () => {
  const handlers = new Map();
  const elements = new Map();
  const attrs = new Map();
  const el = id => {
    if (!elements.has(id)) {
      const a = new Map();
      attrs.set(id, a);
      elements.set(id, {
        id, value: '', hidden: false, textContent: '', dataset: {}, children: [],
        classList: { toggle() {} },
        setAttribute(k, v) { a.set(k, String(v)); },
        getAttribute(k) { return a.get(k); },
        appendChild() {}, replaceChildren() {}, append() {},
        addEventListener(type, fn) { handlers.set(`${id}:${type}`, fn); },
      });
    }
    return elements.get(id);
  };
  const calls = [];
  const token = 'a'.repeat(64);
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.westatement.cn&peer=peer_test&fp=fixture&token=${token}`;
  const pickedCode = code.replace('peer_test', 'peer_album');
  const oldCode = code.replace('peer_test', 'peer_old');
  let tick;
  let stateTick = 0;
  let scanImpl = async () => ({ ok: true, bindCode: code });
  let pickImpl = async () => ({ ok: true, bindCode: pickedCode });
  let bindImpl = async input => { calls.push(input); };
  const bridge = {
    getShellState: () => ({ unlocked: true, tabs: [], pendingBindUri: oldCode, stateTick }),
    scanQrCode: () => scanImpl(),
    pickQrFromGallery: () => pickImpl(),
    bindConsole: input => bindImpl(input),
    discoverWifiConsoles: async () => ({ host: '192.168.1.2', tcpPort: 41762 }),
    pairWifiSixDigit: async input => { calls.push(input); },
  };
  const before = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: el, documentElement: { dataset: {} }, createElement: () => el('created') };
  globalThis.window = { innerWidth: 400, nomotoHarmonyShell: bridge, addEventListener() {}, setInterval(fn) { tick = fn; } };
  try {
    await import(`../harmony/entry/src/main/resources/rawfile/shell.mjs?bind-ui=${Date.now()}`);
    handlers.get('bind-mode-remote:click')();
    assert.equal(el('bind-form').hidden, false);
    assert.equal(el('bind-wifi').hidden, true);
    assert.equal(attrs.get('bind-mode-remote').get('aria-selected'), 'true');
    assert.equal(attrs.get('bind-mode-wifi').get('aria-selected'), 'false');

    await handlers.get('btn-scan-qr:click')();
    assert.equal(el('input-bind-code').value, code);
    assert.equal(el('bind-status').textContent.includes(token), false, '状态文案不得泄露绑定码');
    stateTick++;
    tick();
    assert.equal(el('input-bind-code').value, code, '状态刷新不能用旧深链覆盖扫码结果');

    await handlers.get('btn-pick-qr:click')();
    assert.equal(el('input-bind-code').value, pickedCode);
    pickImpl = async () => ({ ok: false, error: 'PHOTO_PICKER_UNAVAILABLE' });
    await handlers.get('btn-pick-qr:click')();
    assert.match(el('bind-status').textContent, /不可用/);
    pickImpl = async () => { throw new Error(`gallery failed for ${code}`); };
    await handlers.get('btn-pick-qr:click')();
    assert.equal(el('bind-status').textContent.includes(token), false, '选图异常不得泄露绑定码');
    assert.equal(el('bind-status').textContent.includes('autoloop://bind'), false);

    scanImpl = async () => { throw new Error(`camera failed ${code}`); };
    await handlers.get('btn-scan-qr:click')();
    assert.equal(el('bind-status').textContent.includes(token), false, '扫码异常不得泄露绑定码');
    assert.equal(el('bind-status').textContent.includes('autoloop://bind'), false);

    el('input-bind-code').value = code;
    bindImpl = async () => { throw new Error(`upstream rejected ${code}`); };
    await handlers.get('bind-form:submit')({ preventDefault() {} });
    assert.equal(el('bind-status').textContent.includes(token), false, '绑定失败提示不得泄露绑定码');
    assert.equal(el('bind-status').textContent.includes('autoloop://bind'), false);

    bindImpl = async input => { calls.push(input); };
    await handlers.get('bind-form:submit')({ preventDefault() {} });
    assert.equal(calls[0].bindCode, code);
    assert.equal(el('input-bind-code').value, '', '绑定成功后应清空输入框里的一次性绑定码');

    handlers.get('bind-mode-wifi:click')();
    assert.equal(el('bind-wifi').hidden, false);
    assert.equal(el('bind-form').hidden, true);
    el('input-wifi-pin').value = '123456';
    await handlers.get('btn-wifi-bind:click')();
    assert.equal(calls[1].pairCode, '123456');
    assert.equal(calls[1].host, '192.168.1.2');
    assert.equal(el('input-wifi-pin').value, '', '6 位码绑定成功后应清空输入框');
  } finally {
    globalThis.document = before.document;
    globalThis.window = before.window;
  }
});

test('鸿蒙同 Wi-Fi 六位码连续绑定两台（主机与随机端口均变化）两次均一次成功', async () => {
  const handlers = new Map();
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) {
      const a = new Map();
      elements.set(id, {
        id, value: '', hidden: false, textContent: '', dataset: {}, children: [],
        classList: { toggle() {} },
        setAttribute(k, v) { a.set(k, String(v)); },
        getAttribute(k) { return a.get(k); },
        appendChild() {}, replaceChildren() {}, append() {},
        addEventListener(type, fn) { handlers.set(`${id}:${type}`, fn); },
      });
    }
    return elements.get(id);
  };
  const targets = [
    { host: '192.168.1.2', tcpPort: 50001, consoleName: '控制台一' },
    { host: '192.168.1.9', tcpPort: 50002, consoleName: '控制台二' },
  ];
  let discoverCalls = 0;
  const calls = [];
  const bridge = {
    getShellState: () => ({ unlocked: true, tabs: [] }),
    discoverWifiConsoles: async () => {
      const target = targets[Math.min(discoverCalls, targets.length - 1)];
      discoverCalls += 1;
      return { ...target };
    },
    pairWifiSixDigit: async input => {
      const expected = targets[Math.min(calls.length, targets.length - 1)];
      if (input.host !== expected.host || input.tcpPort !== expected.tcpPort) {
        throw new Error(`发现的控制台与当前目标不一致: ${input.host}:${input.tcpPort}`);
      }
      calls.push(input);
    },
  };
  const before = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: el, documentElement: { dataset: {} }, createElement: () => el('created') };
  globalThis.window = { innerWidth: 400, nomotoHarmonyShell: bridge, addEventListener() {}, setInterval() {} };
  try {
    await import(`../harmony/entry/src/main/resources/rawfile/shell.mjs?wifi-consecutive=${Date.now()}`);
    el('input-wifi-pin').value = '123456';
    await handlers.get('btn-wifi-bind:click')();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, '192.168.1.2');
    assert.equal(calls[0].tcpPort, 50001);
    assert.equal(calls[0].consoleName, '控制台一');
    assert.equal(el('input-wifi-pin').value, '', '6 位码绑定成功后应清空输入框');
    assert.equal(el('bind-status').textContent, '同 Wi-Fi 6 位码绑定成功');

    el('input-wifi-pin').value = '654321';
    await handlers.get('btn-wifi-bind:click')();
    assert.equal(discoverCalls, 2, '第二次绑定应重新发现控制台而不是复用缓存');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].host, '192.168.1.9');
    assert.equal(calls[1].tcpPort, 50002);
    assert.equal(calls[1].consoleName, '控制台二');
    assert.equal(el('input-wifi-pin').value, '', '6 位码绑定成功后应清空输入框');
    assert.equal(el('bind-status').textContent, '同 Wi-Fi 6 位码绑定成功');
  } finally {
    globalThis.document = before.document;
    globalThis.window = before.window;
  }
});

test('设计基线 harmony-device-bind（2026-12-23 主线收口）主备 verifier 校验通过', async () => {
  const baseline = loadDesignBaseline({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-23-mainline-closeout/design-manifest.json',
    approvalPath: 'docs/design/2026-12-23-mainline-closeout/design-approval.json',
  });
  const verifier = await import('../docs/design/2026-12-23-mainline-closeout/verifier.mjs');
  const fallback = await import('../docs/design/2026-12-23-mainline-closeout/fallback.mjs');
  const evidenceRoot = makeWorkspaceTempDir('harmony-device-bind-ev-');
  const contract = { surfaceIds: ['harmony-device-bind'] };
  const approvedSamples = [{
    surfaceId: 'harmony-device-bind',
    path: path.join(repoRoot, 'docs/2026-12-22-device-binding-redesign.html'),
  }];
  try {
    for (const [name, mod] of [['primary', verifier], ['fallback', fallback]]) {
      const evidenceDir = path.join(evidenceRoot, name);
      const evidence = await mod.verify({ worktree: repoRoot, evidenceDir, designBaseline: baseline, contract, approvedSamples });
      assert.equal(evidence.ok, true, `${name}: ${JSON.stringify(evidence.checks)}`);
      validateDesignEvidence({ evidence, designBaseline: baseline, contract, nodeId: 'harmony-binding', evidenceDir });
    }
  } finally {
    cleanupWorkspaceTempDir(evidenceRoot);
  }
});

test('同中转双控制台：相同中转地址按 peer 隔离存储分区与硬件凭据，撤销单台不影响另一台', async () => {
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  const shellMod = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');

  const backingAssets = new Map();
  const mockAssetApi = {
    Tag: { SECRET: 1, ALIAS: 2, ACCESSIBILITY: 3, CONFLICT_RESOLUTION: 4, RETURN_TYPE: 5 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 },
    ConflictResolution: { OVERWRITE: 1 },
    ReturnType: { ALL: 0 },
    async add(attr) { backingAssets.set(Buffer.from(attr.get(2)).toString('utf8'), Uint8Array.from(attr.get(1))); },
    async query(attr) {
      const hit = backingAssets.get(Buffer.from(attr.get(2)).toString('utf8'));
      if (!hit) return [];
      const row = new Map();
      row.set(1, hit);
      return [row];
    },
    async remove(attr) { backingAssets.delete(Buffer.from(attr.get(2)).toString('utf8')); },
  };

  class FakeWebSchemeHandler {
    constructor() { this.startHandler = null; }
    onRequestStart(fn) { this.startHandler = fn; }
  }
  class FakeWebSchemeHandlerResponse {
    constructor() { this.status = 200; this.headers = {}; this.mimeType = ''; }
    setStatus(code) { this.status = code; }
    setStatusText() {}
    setMimeType(mime) { this.mimeType = mime; }
    setEncoding() {}
    setHeaderByName(k, v) { this.headers[String(k).toLowerCase()] = v; }
  }
  class FakeWebviewController {
    static customizeSchemes() {}
    constructor() { this.proxies = new Map(); this.schemeHandlers = new Map(); this.scripts = []; }
    registerJavaScriptProxy(obj, name, methodList) { this.proxies.set(name, { obj, methodList }); }
    setWebSchemeHandler(scheme, handler) { this.schemeHandlers.set(scheme, handler); }
    runJavaScript(code) { this.scripts.push(code); return Promise.resolve(''); }
  }
  const fakeWebviewApi = {
    customizeSchemes: () => {},
    createWebController: () => new FakeWebviewController(),
    createSchemeHandler: () => new FakeWebSchemeHandler(),
    createSchemeResponse: () => new FakeWebSchemeHandlerResponse(),
  };

  const ability = new abilityMod.EntryAbility();
  ability.context = {
    resourceManager: {
      getRawFileContentSync(relPath) {
        if (relPath === 'console/index.html') return Buffer.from('<!doctype html><html><body>console</body></html>', 'utf8');
        throw new Error(`ENOENT: ${relPath}`);
      },
    },
  };
  ability.configureRuntimeForTest({
    webviewApi: fakeWebviewApi,
    assetApi: mockAssetApi,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    fetchImpl: async url => {
      const u = String(url);
      if (u.includes('/peer/alpha01/') || u.includes('/v1/relay/alpha01/')) {
        return new Response(JSON.stringify({ ok: true, deviceToken: 'tok-hm-alpha', consoleName: '鸿蒙主机甲' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/peer/beta02/') || u.includes('/v1/relay/beta02/')) {
        return new Response(JSON.stringify({ ok: true, deviceToken: 'tok-hm-beta', consoleName: '鸿蒙主机乙' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  ability.onCreate({ action: 'ohos.want.action.home' }, {});
  ability.onWindowStageCreate({
    getMainWindowSync: () => ({ getWindowProperties: () => ({ windowRect: { width: 2584, height: 1828 } }), on: () => {} }),
    loadContent: (_route, cb) => cb?.(null),
  });

  const runtime = abilityMod.getActiveHarmonyStageRuntime();
  const shellWebCtrl = runtime.getShellWebController();
  runtime.attachShellWebController(shellWebCtrl);
  const bridge = shellWebCtrl.proxies.get('nomotoHarmonyShell').obj;
  const shellCtrl = shellMod.createHarmonyShellController({ bridge });
  assert.equal((await bridge.authenticateBiometric()).ok, true);

  const bindAlpha = await shellCtrl.bindByCode({
    bindCode: 'autoloop://bind?route=https%3A%2F%2Fvpn.nomoto.example&peer=alpha01&fp=fp-a&token=' + 'a'.repeat(64),
    deviceName: 'HUAWEI Pura X Max',
    consoleName: '鸿蒙主机甲',
  });
  const bindBeta = await shellCtrl.bindByCode({
    bindCode: 'autoloop://bind?route=https%3A%2F%2Fvpn.nomoto.example&peer=beta02&fp=fp-b&token=' + 'b'.repeat(64),
    deviceName: 'HUAWEI Pura X Max',
    consoleName: '鸿蒙主机乙',
  });
  assert.equal(bindAlpha.consoleId, 'peer_alpha01');
  assert.equal(bindBeta.consoleId, 'peer_beta02');

  const tabAlpha = runtime.getTabPool().getTabState('peer_alpha01');
  const tabBeta = runtime.getTabPool().getTabState('peer_beta02');
  assert.notEqual(tabAlpha.partition, tabBeta.partition, '同中转两台控制台必须使用独立存储分区');
  assert.equal(runtime.getNativeBridge().getCachedDeviceToken('peer_alpha01'), 'tok-hm-alpha');
  assert.equal(runtime.getNativeBridge().getCachedDeviceToken('peer_beta02'), 'tok-hm-beta');

  // 撤销主机甲：仅清甲的凭据与标签，主机乙在同中转下保留凭据与标签
  const revokeRes = await bridge.revokeConsole('peer_alpha01');
  assert.equal(revokeRes.ok, true);
  assert.equal(runtime.getNativeBridge().getCachedDeviceToken('peer_alpha01'), null);
  assert.equal(runtime.getTabPool().getTabState('peer_alpha01'), null);
  assert.equal(runtime.getNativeBridge().getCachedDeviceToken('peer_beta02'), 'tok-hm-beta');
  assert.ok(runtime.getTabPool().getTabState('peer_beta02'), '同中转主机乙标签不得受主机甲撤销影响');
});

test('EntryAbility + Index.ets：下载进度实时上推壳层、不抢占全屏，支持分享与清理，且设计基线 harmony-download-progress 校验通过', async () => {
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  const { buildIndexPageArkTs } = await import('../scripts/build-harmony.mjs');

  for (const method of ['downloadArtifact', 'openArtifact', 'shareArtifact', 'getLatestDownloadProgress', 'clearDownloadProgress']) {
    assert.ok(abilityMod.SHELL_PROXY_METHODS.includes(method), `SHELL_PROXY_METHODS 缺少 ${method}`);
  }

  const indexSrc = buildIndexPageArkTs();
  assert.match(indexSrc, /downloadProgress:\s*ArtifactDownloadProgressEvent \| null = null/);
  assert.match(indexSrc, /ProgressType\.Linear/, 'Index.ets 必须渲染非阻塞线性下载进度条');
  assert.match(indexSrc, /Button\('打开'\)[\s\S]{0,600}openArtifact\(/, 'Index.ets 下载完成后必须渲染「打开」按钮并调用 openArtifact');
  assert.match(indexSrc, /onLoadIntercept[\s\S]{0,1000}downloadArtifact\(tab\.consoleId/);
  assert.match(indexSrc, /onDownloadStart[\s\S]{0,1000}downloadArtifact\(tab\.consoleId/);

  const scripts = [];
  const fakeWebviewApi = {
    customizeSchemes: () => {},
    createWebController: () => ({
      registerJavaScriptProxy() {},
      setWebSchemeHandler() {},
      runJavaScript(code) { scripts.push(String(code)); return Promise.resolve(''); },
    }),
    createSchemeHandler: () => ({ onRequestStart() {} }),
    createSchemeResponse: () => ({ setStatus() {}, setStatusText() {}, setMimeType() {}, setEncoding() {}, setHeaderByName() {} }),
  };

  const progressEvents = [];
  const dirStoreMap = new Map();
  const writtenFiles = new Map();
  const backingAssets = new Map();
  const mockAssetApi = {
    Tag: { SECRET: 1, ALIAS: 2, ACCESSIBILITY: 3, CONFLICT_RESOLUTION: 4, RETURN_TYPE: 5 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 },
    ConflictResolution: { OVERWRITE: 1 },
    ReturnType: { ALL: 0 },
    async add(attr) { backingAssets.set(Buffer.from(attr.get(2)).toString('utf8'), Uint8Array.from(attr.get(1))); },
    async query(attr) {
      const hit = backingAssets.get(Buffer.from(attr.get(2)).toString('utf8'));
      if (!hit) return [];
      const row = new Map();
      row.set(1, hit);
      return [row];
    },
    async remove(attr) { backingAssets.delete(Buffer.from(attr.get(2)).toString('utf8')); },
  };
  let pickerCalls = 0;
  const openedArtifacts = [];
  const payload = new Uint8Array(1024 * 1024 + 512 * 1024);
  payload.fill(65);
  const runtime = abilityMod.createHarmonyStageRuntime({
    webviewApi: fakeWebviewApi,
    assetApi: mockAssetApi,
    preferencesApi: {
      open: async () => ({
        get: async (k, d) => (dirStoreMap.has(k) ? dirStoreMap.get(k) : d),
        put: async (k, v) => { dirStoreMap.set(k, v); },
        flush: async () => {},
      }),
    },
    documentPicker: {
      save: async (opts) => {
        pickerCalls += 1;
        assert.equal(opts.pickerMode, 1, '必须使用 DocumentPickerMode.DOWNLOAD（1）免选目录直存');
        return ['file://docs/storage/Users/currentUser/Download/cool.autoloop.console.hm'];
      },
    },
    artifactFileOps: {
      exists: (dir, name) => writtenFiles.has(`${dir}${name}`),
      write: (dir, name, bytes) => { writtenFiles.set(`${dir}${name}`, bytes.byteLength); },
    },
    openArtifactImpl: async (uri, fileName, mimeType) => {
      openedArtifacts.push({ uri, fileName, mimeType });
      return { ok: true, opened: true, uri, fileName, mimeType };
    },
    onDownloadProgress: (ev) => { progressEvents.push(ev); },
    fetchImpl: async (url, init) => {
      const range = String(init?.headers?.Range || init?.headers?.range || '');
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(payload.byteLength - 1, Number(m[2]));
        return new Response(payload.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${payload.byteLength}` },
        });
      }
      return new Response(payload, { status: 200 });
    },
  });
  await runtime.getNativeBridge().ready;
  runtime.getTunnelClient().registerPeer({
    consoleId: 'peer_dl',
    peerId: 'dl',
    origin: 'https://console.example',
    deviceToken: 'tok-dl',
  });
  runtime.getTabPool().openOrActivateTab({ consoleId: 'peer_dl', title: '测试机', origin: 'https://console.example' });

  // 第一次下载：DOWNLOAD 模式拉取目录并持久化到 preferences，连续上报 downloading -> saving -> done
  const res1 = await runtime.getShellBridge().downloadArtifact('peer_dl', { sessionId: 's1', path: 'docs/demo.html' });
  assert.equal(res1.ok, true, `res1=${JSON.stringify(res1)} progress=${JSON.stringify(progressEvents)}`);
  assert.equal(res1.fileName, 'demo.html');
  assert.equal(pickerCalls, 1);
  assert.equal(runtime.getShellBarHeightVp(), 0, '下载进度展示不得把顶层壳强行撑满 100% 阻塞控制台');
  assert.deepEqual(progressEvents.map((e) => e.phase), ['downloading', 'downloading', 'downloading', 'saving', 'done']);
  assert.equal(runtime.getLatestDownloadProgress()?.phase, 'done');
  assert.equal(runtime.getShellBridge().getShellState().downloadProgress?.phase, 'done');
  assert.ok(scripts.some((s) => s.includes('nomoto:download-progress')), '进度事件必须推送到壳页');

  // 第二次下载同名文件：复用已持久化下载目录 URI（不再调 picker）并自动编号 demo (1).html
  const res2 = await runtime.getShellBridge().downloadArtifact('peer_dl', { sessionId: 's1', path: 'docs/demo.html' });
  assert.equal(res2.ok, true);
  assert.equal(res2.fileName, 'demo (1).html');
  assert.equal(pickerCalls, 1, '持久化下载目录 URI 复用后不应重复拉起 DocumentViewPicker');

  // 下载完成后经桥直接打开已保存的 file:// URI
  const openRes = await runtime.getShellBridge().openArtifact({ uri: res2.savedPath, fileName: res2.fileName });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.opened, true);
  assert.deepEqual(openedArtifacts, [{
    uri: res2.savedPath,
    fileName: 'demo (1).html',
    mimeType: 'text/html',
  }]);

  runtime.getShellBridge().clearDownloadProgress();
  assert.equal(runtime.getLatestDownloadProgress(), null);

  // 设计基线 harmony-download-progress 主备 verifier 校验通过
  const baseline = loadDesignBaseline({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-27-model-tier-strategy/design-manifest.json',
    approvalPath: 'docs/design/2026-12-27-model-tier-strategy/design-approval.json',
  });
  const verifier = await import('../docs/design/2026-12-27-model-tier-strategy/verifier.mjs');
  const fallback = await import('../docs/design/2026-12-27-model-tier-strategy/fallback.mjs');
  const evidenceRoot = makeWorkspaceTempDir('harmony-download-progress-ev-');
  const contract = { surfaceIds: ['harmony-download-progress'] };
  const approvedSamples = [{
    surfaceId: 'harmony-download-progress',
    path: path.join(repoRoot, 'docs/2026-12-27-model-tier-design/harmony-preview-dl-after.jpg'),
  }];
  try {
    for (const [name, mod] of [['primary', verifier], ['fallback', fallback]]) {
      const evidenceDir = path.join(evidenceRoot, name);
      const evidence = await mod.verify({ worktree: repoRoot, evidenceDir, designBaseline: baseline, contract, approvedSamples });
      assert.equal(evidence.ok, true, `${name}: ${JSON.stringify(evidence.checks)}`);
      validateDesignEvidence({ evidence, designBaseline: baseline, contract, nodeId: 'harmony-download-progress', evidenceDir });
    }
  } finally {
    cleanupWorkspaceTempDir(evidenceRoot);
  }
});

test('NomotoSchemeHandler：不可用与高风险操作返回明确 403 REMOTE_OPERATION_UNAVAILABLE，取消超时返回 DAG_CANCEL_UNCERTAIN', async () => {
  const scheme = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const forwarded = [];
  const haptics = [];
  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'c-remote',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-harmony-remote',
    readStaticAsset: () => null,
    verifyOperationAuth: async () => ({ ok: true, method: 'FINGERPRINT' }),
    triggerHaptic: async pattern => { haptics.push(pattern); return { ok: true, pattern, pulses: pattern === 'error' ? 2 : 1 }; },
    forwardApi: async (targetPath, init) => {
      forwarded.push({ targetPath, method: init.method });
      const err = new Error('request timed out');
      err.name = 'AbortError';
      throw err;
    },
  });

  const blockedCases = [
    ['POST', '/api/dag-runs/dag_1/slots/1/slot-release', /释放槽位.*控制台浏览器/],
    ['POST', '/api/dag-runs/dag_1/slot-release', /释放槽位.*控制台浏览器/],
    ['POST', '/api/dag-runs/dag_1/revive', /复活.*控制台浏览器/],
    ['POST', '/api/dag-runs/dag_1/reconcile-delivery', /交付对账.*控制台浏览器/],
    ['GET', '/api/devices', /设备.*控制台浏览器/],
    ['POST', '/api/scheduling-sessions/s1/mission/reconcile', /主线.*控制台浏览器/],
    ['POST', '/api/runs/r1/cancel', /控制台浏览器/],
  ];
  for (const [method, pathname, pattern] of blockedCases) {
    assert.equal(scheme.harmonyDevicePath(method, pathname), null, `应拒绝映射: ${method} ${pathname}`);
    const res = await handler({
      url: `nomoto://console${pathname}`,
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
      body: method === 'POST' ? '{}' : null,
    });
    assert.equal(res.status, 403, `${method} ${pathname}`);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'REMOTE_OPERATION_UNAVAILABLE', `${method} ${pathname}`);
    assert.match(body.error, pattern, `${method} ${pathname}: ${body.error}`);
  }
  assert.equal(forwarded.length, 0, '不可用操作绝不触达远端控制台');

  const cancelTimeout = await handler({
    url: 'nomoto://console/api/dag-runs/dag_1/cancel',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(cancelTimeout.status, 502);
  const timeoutBody = JSON.parse(cancelTimeout.body);
  assert.equal(timeoutBody.code, 'DAG_CANCEL_UNCERTAIN');
  assert.match(timeoutBody.error, /取消/);
  assert.deepEqual(haptics, ['error']);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].targetPath, '/api/mobile/dag-runs/dag_1/cancel');
});

test('#1626 NomotoSchemeHandler 与 HarmonyTunnelClient：POST /api/scheduling-sessions 补齐 SESSION_CREATE_UNCERTAIN 与 30s 超时', async () => {
  // 静态契约：源码显式包含 SESSION_CREATE_UNCERTAIN 与 30000ms 会话创建超时
  const schemeSrc = readFileSync(path.join(repoRoot, 'harmony/entry/src/main/ets/NomotoSchemeHandler.ets'), 'utf8');
  const tunnelSrc = readFileSync(path.join(repoRoot, 'harmony/entry/src/main/ets/HarmonyTunnelClient.ets'), 'utf8');
  assert.match(schemeSrc, /SESSION_CREATE_UNCERTAIN/, 'NomotoSchemeHandler 必须包含 SESSION_CREATE_UNCERTAIN 契约');
  assert.match(tunnelSrc, /30000/, 'HarmonyTunnelClient 必须将新建会话超时放宽至 30000ms');

  const scheme = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const tunnel = await importArkTsModule('harmony/entry/src/main/ets/HarmonyTunnelClient.ets');

  // 1) NomotoSchemeHandler：POST /api/scheduling-sessions 抛出超时异常 -> 502 + SESSION_CREATE_UNCERTAIN
  let mode = 'throw-timeout';
  const schemeCalls = [];
  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'c-session-create',
    getFoldMode: () => 'outer',
    canAccess: () => true,
    getDeviceToken: () => 'tok-session-create',
    readStaticAsset: () => null,
    forwardApi: async (targetPath, init) => {
      schemeCalls.push({ targetPath, method: init.method, timeoutMs: init.timeoutMs });
      if (mode === 'throw-timeout') {
        const err = new Error('DIRECT_CONNECT_TIMEOUT');
        throw err;
      }
      if (mode === 'upstream-502-offline') {
        return {
          status: 502,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ error: '目标电脑控制台当前不可达', code: 'HOST_OFFLINE' }),
        };
      }
      if (mode === 'upstream-502-html') {
        return {
          status: 502,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<html>Bad Gateway</html>',
        };
      }
      if (mode === 'upstream-409-conflict') {
        return {
          status: 409,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ error: '已有未关闭会话', conflict: { sessionId: 'old-1', kind: 'normal', project: '/p' } }),
        };
      }
      if (mode === 'upstream-502-business') {
        return {
          status: 502,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ error: '模拟：Codex 启动失败' }),
        };
      }
      return {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ error: 'Codex 启动失败' }),
      };
    },
  });

  const postCreate = () => handler({
    url: 'nomoto://console/api/scheduling-sessions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: '/p', prompt: 'hi', kind: 'normal' }),
  });

  const resTimeout = await postCreate();
  assert.equal(resTimeout.status, 502);
  assert.equal(JSON.parse(resTimeout.body).code, 'SESSION_CREATE_UNCERTAIN');
  assert.equal(schemeCalls[0].targetPath, '/api/mobile/sessions');
  assert.ok(Number(schemeCalls[0].timeoutMs) >= 30000, `NomotoSchemeHandler 转发新建会话应标记 >=30000ms 超时，实际 ${schemeCalls[0].timeoutMs}`);

  mode = 'upstream-502-offline';
  const resOffline = await postCreate();
  assert.equal(resOffline.status, 502);
  assert.equal(JSON.parse(resOffline.body).code, 'SESSION_CREATE_UNCERTAIN');

  mode = 'upstream-502-html';
  const resHtml = await postCreate();
  assert.equal(resHtml.status, 502);
  assert.equal(JSON.parse(resHtml.body).code, 'SESSION_CREATE_UNCERTAIN');

  // 反例：明确的 409 冲突、502 业务 JSON 错误与 500 JSON 业务错误必须原样透传，不得误改写为 SESSION_CREATE_UNCERTAIN
  mode = 'upstream-409-conflict';
  const resConflict = await postCreate();
  assert.equal(resConflict.status, 409);
  assert.equal(JSON.parse(resConflict.body).conflict?.sessionId, 'old-1');

  mode = 'upstream-502-business';
  const res502Biz = await postCreate();
  assert.equal(res502Biz.status, 502);
  assert.equal(JSON.parse(res502Biz.body).code, undefined);
  assert.equal(JSON.parse(res502Biz.body).error, '模拟：Codex 启动失败');

  mode = 'upstream-500-json';
  const res500 = await postCreate();
  assert.equal(res500.status, 500);
  assert.equal(JSON.parse(res500.body).code, undefined);
  assert.equal(JSON.parse(res500.body).error, 'Codex 启动失败');

  // 2) HarmonyTunnelClient：POST /api/mobile/sessions 远端超时放宽至 30000ms，普通请求仍保持默认 12000ms；超时返回 SESSION_CREATE_UNCERTAIN 且不跨通道重发
  const observedFetch = [];
  let failRelayWithTimeout = false;
  const client = tunnel.createHarmonyTunnelClient({
    getDeviceInstallId: async () => 'harmony-install-1626',
    fetchImpl: async (url, init) => {
      observedFetch.push({ url, method: init?.method, timeoutMs: init?.timeoutMs });
      if (failRelayWithTimeout && url.includes('/v1/relay/')) {
        throw new Error('DIRECT_CONNECT_TIMEOUT');
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({ id: 'sess-ok' }),
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ id: 'sess-ok' })).buffer,
      };
    },
  });
  client.registerPeer({
    consoleId: 'c-1626',
    peerId: 'peer-1626',
    origin: 'https://console.example.com',
    vpnRoute: 'https://relay.example.com',
    vpnTicket: 'ticket-1626',
    deviceToken: 'dev-tok-1626',
  });

  await client.fetchForConsole('c-1626', '/api/mobile/state', { method: 'GET' });
  assert.equal(observedFetch.at(-1)?.timeoutMs, 12000, '普通 GET 请求应继续使用默认 12000ms 远端超时');

  await client.fetchForConsole('c-1626', '/api/mobile/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: '/p', prompt: 'hello', kind: 'normal' }),
  });
  assert.equal(observedFetch.at(-1)?.timeoutMs, 30000, 'POST /api/mobile/sessions 远端超时必须放宽至 30000ms');

  // relay 超时后直接返回 502 SESSION_CREATE_UNCERTAIN，绝不再向自有域名重发一次非幂等新建请求
  observedFetch.length = 0;
  failRelayWithTimeout = true;
  const timedOutRes = await client.fetchForConsole('c-1626', '/api/mobile/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: '/p', prompt: 'hello', kind: 'normal' }),
  });
  assert.equal(timedOutRes.status, 502);
  assert.equal(JSON.parse(await timedOutRes.text()).code, 'SESSION_CREATE_UNCERTAIN');
  assert.equal(observedFetch.length, 1, '新建会话在 relay 超时后绝不得再向 custom-domain 重发导致重复建会话');

  // 3) P2-1 回归：lanOrigin 收到 502 时对非幂等 POST /api/mobile/sessions 绝不穿透重发到 relay/custom-domain
  const lanCalls = [];
  let lanBehavior = 'status-502'; // 'status-502' | 'biz-err-2300028' | 'error-obj-2300028'
  const lanClient = tunnel.createHarmonyTunnelClient({
    getDeviceInstallId: async () => 'harmony-install-p2-1',
    fetchImpl: async (url, init) => {
      lanCalls.push({ url, method: init?.method, timeoutMs: init?.timeoutMs });
      if (url.startsWith('http://192.168.1.9:50761')) {
        if (lanBehavior === 'status-502') {
          const payload = JSON.stringify({ error: '模拟：Codex 启动失败' });
          return {
            ok: false,
            status: 502,
            headers: new Map([['content-type', 'application/json']]),
            text: async () => payload,
            arrayBuffer: async () => new TextEncoder().encode(payload).buffer,
          };
        }
        if (lanBehavior === 'biz-err-2300028') {
          // 模拟 HarmonyOS NetworkKit 抛出的纯对象 BusinessError（非 Error 实例，code=2300028）
          throw { code: 2300028, message: 'Operation timed out' };
        }
        if (lanBehavior === 'error-obj-2300028') {
          // 模拟带数字 code=2300028 但 message 不含 timeout 字样的 Error 对象
          throw Object.assign(new Error('network request aborted'), { code: 2300028 });
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({ id: 'should-not-duplicate' }),
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ id: 'should-not-duplicate' })).buffer,
      };
    },
  });
  lanClient.registerPeer({
    consoleId: 'c-lan-502',
    peerId: 'peer-lan-502',
    lanOrigin: 'http://192.168.1.9:50761',
    origin: 'https://console.example.com',
    vpnRoute: 'https://relay.example.com',
    vpnTicket: 'ticket-lan',
    deviceToken: 'dev-tok-lan',
  });

  // 3a) 普通 GET 在 lanOrigin 收到 502 时仍应继续回退 relay（不破坏既有容灾）
  lanCalls.length = 0;
  lanBehavior = 'status-502';
  const getFallbackRes = await lanClient.fetchForConsole('c-lan-502', '/api/mobile/state', { method: 'GET' });
  assert.equal(getFallbackRes.status, 200);
  assert.equal(lanCalls.length, 2, '普通幂等 GET 收到 lanOrigin 502 应继续回退 relay');

  // 重新恢复 p2p 状态后测试非幂等 POST /api/mobile/sessions
  lanClient.registerPeer({
    consoleId: 'c-lan-502',
    peerId: 'peer-lan-502',
    lanOrigin: 'http://192.168.1.9:50761',
    origin: 'https://console.example.com',
    vpnRoute: 'https://relay.example.com',
    vpnTicket: 'ticket-lan',
    deviceToken: 'dev-tok-lan',
  });
  lanCalls.length = 0;
  lanBehavior = 'status-502';
  const post502Res = await lanClient.fetchForConsole('c-lan-502', '/api/mobile/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: '/p', prompt: 'hello', kind: 'normal' }),
  });
  assert.equal(post502Res.status, 502);
  assert.equal(JSON.parse(await post502Res.text()).error, '模拟：Codex 启动失败');
  assert.equal(lanCalls.length, 1, '非幂等 POST /api/mobile/sessions 在 lanOrigin 收到 502 后绝不得穿透重发 relay/custom-domain');

  // 3b) NetworkKit BusinessError(2300028) 纯对象超时：识别为超时并返回 SESSION_CREATE_UNCERTAIN，绝不穿透重发
  lanCalls.length = 0;
  lanBehavior = 'biz-err-2300028';
  const bizTimeoutRes = await lanClient.fetchForConsole('c-lan-502', '/api/mobile/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: '/p', prompt: 'hello', kind: 'normal' }),
  });
  assert.equal(bizTimeoutRes.status, 502);
  assert.equal(JSON.parse(await bizTimeoutRes.text()).code, 'SESSION_CREATE_UNCERTAIN');
  assert.equal(lanCalls.length, 1, 'p2p 遇到 NetworkKit BusinessError(2300028) 超时应返回 SESSION_CREATE_UNCERTAIN 且不穿透重发');

  // 3c) Error 实例带 code=2300028 且无 timeout 文案：同样识别为超时且不穿透重发
  lanCalls.length = 0;
  lanBehavior = 'error-obj-2300028';
  const errCodeTimeoutRes = await lanClient.fetchForConsole('c-lan-502', '/api/mobile/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: '/p', prompt: 'hello', kind: 'normal' }),
  });
  assert.equal(errCodeTimeoutRes.status, 502);
  assert.equal(JSON.parse(await errCodeTimeoutRes.text()).code, 'SESSION_CREATE_UNCERTAIN');
  assert.equal(lanCalls.length, 1, '带 code=2300028 的 Error 应识别为超时且不穿透重发');
});
