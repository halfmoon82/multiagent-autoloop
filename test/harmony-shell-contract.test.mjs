// 原生鸿蒙独立包名薄 Stage 壳、多控制台保活协议桥、进程内用户态直连通道与两级构建脚本契约测试（RED -> GREEN）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { desktopDevicePath } from '../desktop/src/device-view.mjs';
import { loadDesignBaseline } from '../src/design-baseline.mjs';
import { validateDesignEvidence } from '../src/design-verify.mjs';
import { collectFiles, scanSensitiveText } from '../scripts/release.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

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

  const forwarded = [];
  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'c-home',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-harmony-01',
    readStaticAsset: rel => (rel === 'index.html' ? '<!doctype html><html lang="zh-CN"><head></head><body></body></html>' : null),
    forwardApi: async (targetPath, init) => {
      forwarded.push({ targetPath, headers: init.headers, method: init.method });
      if (targetPath.includes('/preview-ticket')) {
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: 'tkt-hm-1' }) };
      }
      if (targetPath.startsWith('/mobile/preview?ticket=')) {
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<article>artifact preview</article>' };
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
});

test('NativeCapabilities：强制校验 isMainFrame && origin === nomoto://console，PushKit 上报 harmony 且解绑 1 秒内断流清凭据', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const tunnelMod = await importArkTsModule('harmony/entry/src/main/ets/HarmonyTunnelClient.ets');

  const tunnel = tunnelMod.createHarmonyTunnelClient({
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
  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: tunnel,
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

  const pushRes = await bridge.invoke(mainFrame, 'registerPushToken', {
    consoleId: 'c-studio',
    pushToken: 'hm_push_v3_token',
  });
  assert.equal(pushPayloads.length, 1);
  assert.deepEqual(pushPayloads[0], {
    consoleId: 'c-studio',
    payload: { token: 'hm_push_v3_token', platform: 'harmony' },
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
  assert.equal(shellMod.isValidHarmonyBindInput('autoloop://bind?route=https%3A%2F%2Fvpn.nomoto.example&peer=p1&token=' + 'b'.repeat(64)), true);
});

test('scripts/build-harmony.mjs：--unsigned-verify 退出码 0 输出 SIGNING_PROFILE_PENDING_DEVICE_UDID，配置真机签名后产出 .hap 与 .sha256', () => {
  const scriptPath = path.join(repoRoot, 'scripts/build-harmony.mjs');
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'harmony-build-test-'));
  try {
    const missingEnvPath = path.join(tempRoot, 'missing-signing.env');
    const unsigned = spawnSync(process.execPath, [scriptPath, '--unsigned-verify', '--signing-env', missingEnvPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(unsigned.status, 0, unsigned.stderr || unsigned.stdout);
    assert.match(unsigned.stdout, /SIGNING_PROFILE_PENDING_DEVICE_UDID/);

    // 模拟真机到手登记 UDID 后的 .p7b 与 hvigorw 打包构建链路
    const p7bPath = path.join(tempRoot, 'pura-x-max-debug.p7b');
    const p12Path = path.join(tempRoot, 'autoloop-hm.p12');
    const cerPath = path.join(tempRoot, 'autoloop-hm.cer');
    const fakeHvigor = path.join(tempRoot, 'fake-hvigorw.mjs');
    const outDir = path.join(tempRoot, 'hap-out');
    writeFileSync(p7bPath, 'fixture-p7b-udid-profile');
    writeFileSync(p12Path, 'fixture-keystore');
    writeFileSync(cerPath, 'fixture-cert');
    writeFileSync(fakeHvigor, [
      `#!${process.execPath}`,
      `import { mkdirSync, writeFileSync } from 'node:fs';`,
      `import path from 'node:path';`,
      `const cwd = process.cwd();`,
      `const out = path.join(cwd, 'entry/build/default/outputs/default');`,
      `mkdirSync(out, { recursive: true });`,
      `writeFileSync(path.join(out, 'entry-default-signed.hap'), 'FAKE_SIGNED_HAP_ARM64_PAYLOAD');`,
    ].join('\n'), { mode: 0o755 });

    const signingEnv = path.join(tempRoot, 'harmony-signing.env');
    writeFileSync(signingEnv, [
      `HARMONY_PROFILE_P7B=${p7bPath}`,
      `HARMONY_STORE_FILE=${p12Path}`,
      `HARMONY_CERT_FILE=${cerPath}`,
      `HARMONY_KEY_ALIAS=autoloop_hm`,
      `HARMONY_STORE_PASSWORD=fixture_store_pass`,
      `HARMONY_KEY_PASSWORD=fixture_key_pass`,
      `HARMONY_HVIGORW=${fakeHvigor}`,
    ].join('\n'), { mode: 0o600 });

    const signed = spawnSync(process.execPath, [scriptPath, '--signing-env', signingEnv, '--out-dir', outDir], {
      cwd: repoRoot,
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
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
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
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'harmony-surface3-ev-'));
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
    rmSync(evidenceDir, { recursive: true, force: true });
  }

  const playbook = readRepoText('docs/install/playbook.md');
  assert.match(playbook, /cool\.autoloop\.console\.hm/);
  assert.match(playbook, /--unsigned-verify/);
  assert.match(playbook, /SIGNING_PROFILE_PENDING_DEVICE_UDID/);
  const shipped = new Set(collectFiles(repoRoot).map(f => f.rel));
  assert.ok(shipped.has('scripts/build-harmony.mjs'));
  assert.ok(shipped.has('docs/install/playbook.md'));
});
