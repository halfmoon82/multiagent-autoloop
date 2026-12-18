// Mac 桌面端应用级 VPN 三合一绑定、四态链路徽标、断连顶部非阻塞保活横幅（不白屏）、零 prompt( 与 Surface 3 设计 verifier 回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVpnServiceServer } from '../../vpn-service/src/server.mjs';
import { createConsoleServer } from '../../src/server.mjs';
import { createDeviceStore } from '../../src/device-auth.mjs';
import { loadDesignManifest } from '../../src/design-baseline.mjs';
import { verify as verifyDesignSurface } from '../../docs/design/2026-12-17-app-reliability-and-vpn/verifier.mjs';
import { fakeHub, json, listen } from '../../test/helpers.mjs';
import {
  consoleIdForOrigin,
  consoleIdForPeer,
  createBindingStore,
  parseBindCode,
} from '../src/binding-store.mjs';
import { createDeviceView } from '../src/device-view.mjs';
import { createTabManager } from '../src/main.mjs';
import { createPreloadApi } from '../src/preload.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DESKTOP_SRC_DIR = path.resolve(__dirname, '../src');

function makeTempDir(prefix = 'nomoto-desktop-vpn-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => {
      const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      if (!raw.startsWith('enc:')) throw new Error('corrupt ciphertext');
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    },
  };
}

function listenHttpServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve(`http://${host}:${server.address().port}`);
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  try { server.closeIdleConnections?.(); } catch { /* ignore */ }
  try { server.closeAllConnections?.(); } catch { /* ignore */ }
  await new Promise(resolve => {
    try {
      if (!server.listening) { resolve(); return; }
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function collectFilesRecursive(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

test('desktop/src 生产代码零 prompt( / window.prompt( 且零 macOS NetworkExtension 全局 VPN 注册', () => {
  const files = collectFilesRecursive(DESKTOP_SRC_DIR).filter(f => /\.(mjs|js|html)$/.test(f));
  assert.ok(files.length >= 6);
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const rel = path.relative(REPO_ROOT, file);
    assert.doesNotMatch(content, /\b(?:window\.)?prompt\s*\(/, `${rel} 不得残留 prompt( 调用`);
    assert.doesNotMatch(content, /NEVPNManager|NETunnelProviderManager|NetworkExtension/, `${rel} 严禁注册 macOS 系统全局 VPN`);
  }
});

test('桌面端三合一绑定（同 Wi-Fi 6 位码 / 粘贴备用码 / 扫码 + 自有域名兼容）、统一 consoleId 与四态路由转发', async t => {
  const { createVpnClientBridge } = await import('../src/vpn-client.mjs');

  const vpnDataDir = makeTempDir('desk-vpn-svc-');
  const pushDataDir = makeTempDir('desk-push-svc-');
  const consoleRoot = makeTempDir('desk-console-root-');
  const storeDir = makeTempDir('desk-store-');
  let hub;
  let vpnService;
  let consoleServer;
  let vpnClient;
  t.after(async () => {
    try { vpnClient?.close(); } catch { /* ignore */ }
    await closeServer(consoleServer);
    await closeServer(vpnService?.server);
    await closeServer(hub?.server);
    for (const dir of [vpnDataDir, pushDataDir, consoleRoot, storeDir]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
    }
  });

  const rulesFile = path.join(consoleRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));

  hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, { seq: 1, totals: {}, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] });
    }
    return json(res, { ok: true });
  });

  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);

  const deviceAuth = createDeviceStore({ file: path.join(consoleRoot, 'device-auth.json') });
  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root: consoleRoot,
    deviceAuth,
    rulesFile,
    consoleName: '办公室 Mac Studio',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  const consoleUrl = await listen(consoleServer);

  const writeHeaders = { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleUrl };
  const enabled = await (await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ enabled: true, relayOrigin }),
  })).json();
  const peerId = enabled.vpn.peerId;
  const expectedPeerConsoleId = `con_${createHash('sha256').update(peerId).digest('hex').slice(0, 16)}`;
  assert.equal(consoleIdForPeer(peerId), expectedPeerConsoleId);

  vpnClient = createVpnClientBridge({ dir: storeDir });

  const bindingStore = createBindingStore({
    dir: storeDir,
    safeStorage: createFakeSafeStorage(),
    vpnClient,
  });
  await bindingStore.load();

  // Preload 暴露同 Wi-Fi 发现与 6 位码配对能力（仅向桌面壳开放）
  const invoked = [];
  const preloadShell = createPreloadApi({
    isShell: true,
    ipcRenderer: {
      invoke: async (ch, arg) => { invoked.push([ch, arg]); return { ok: true }; },
      on() {},
    },
  });
  assert.equal(typeof preloadShell.nomotoShell.discoverWifiConsoles, 'function');
  assert.equal(typeof preloadShell.nomotoShell.pairWifiConsole, 'function');

  // 1) 同 Wi-Fi 6 位码绑定
  const gen1 = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ mode: 'wifi' }),
  })).json();
  const wifiRes = await bindingStore.pairWifiConsole({
    host: '127.0.0.1',
    tcpPort: gen1.wifiPair.tcpPort,
    pairCode: gen1.pairCode,
    deviceName: 'MacBook Air 同网配对',
  });
  assert.equal(wifiRes.console.id, expectedPeerConsoleId);
  assert.equal(wifiRes.console.peerId, peerId);
  assert.equal(wifiRes.console.routeLabel, '点对点直连');

  // DeviceView 走应用内通道代理：直连可用时为「点对点直连」，直连受阻无缝切「官方兜底中转」且同一 consoleId 不变，管理路由 /api/devices 严格 403
  const deviceView = createDeviceView({
    bindingStore,
    consoleId: expectedPeerConsoleId,
    canAccess: () => true,
    vpnClient,
  });
  const stateDirect = await deviceView(new Request('nomoto://console/api/state'));
  assert.equal(stateDirect.status, 200);
  assert.equal(vpnClient.getRouteState(expectedPeerConsoleId).label, '点对点直连');

  vpnClient.setDirectBlockedForTest(expectedPeerConsoleId, true);
  const stateRelay = await deviceView(new Request('nomoto://console/api/state'));
  assert.equal(stateRelay.status, 200);
  assert.equal(vpnClient.getRouteState(expectedPeerConsoleId).label, '官方兜底中转');
  assert.equal((await deviceView(new Request('nomoto://console/api/devices'))).status, 403);

  // 2) 无相机粘贴完整备用绑定码（autoloop://bind?route=...）重绑/更新同一 peerId 控制台，保持同一 consoleId 分区
  const gen2 = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: writeHeaders,
    body: '{}',
  })).json();
  const parsedVpnCode = parseBindCode(gen2.backupCode);
  assert.equal(parsedVpnCode.peerId, peerId);
  assert.equal(parsedVpnCode.route, relayOrigin);

  const pasteRes = await bindingStore.bindConsole({
    bindCode: gen2.backupCode,
    deviceName: 'Mac mini 粘贴绑定',
  });
  assert.equal(pasteRes.console.id, expectedPeerConsoleId, '带同一 peerId 的备用码绑定必须落入同一稳定 consoleId');

  // 3) 自有域名绑定保持 100% 原 consoleIdForOrigin 分区兼容
  await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ enabled: false }),
  });
  const genLegacy = deviceAuth.createBinding('admin', { origin: consoleUrl });
  const ownDomainRes = await bindingStore.bindConsole({
    bindCode: genLegacy.qrPayload,
    deviceName: '自有域名兼容 Mac',
  });
  assert.equal(ownDomainRes.console.id, consoleIdForOrigin(consoleUrl));
  assert.equal(ownDomainRes.console.peerId || null, null);
  assert.equal(ownDomainRes.console.routeLabel, '自有域名');
});

test('桌面标签页断连顶部非阻塞横幅保活不白屏（自有域名与官方通道双模式独立验收）', async t => {
  const storeDir = makeTempDir('desk-keepalive-');
  t.after(() => rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const consoleA = {
    id: 'con_1111222233334444',
    origin: 'https://domain.example.com',
    name: '自有域名控制台',
    peerId: null,
    partition: 'persist:console-con_1111222233334444',
  };
  const consoleB = {
    id: 'con_aaaabbbbccccdddd',
    origin: 'http://127.0.0.1:59999',
    name: '官方通道控制台',
    peerId: 'peer_111122223333444455556666',
    vpnRoute: 'https://vpn.nomoto.example.com',
    partition: 'persist:console-con_aaaabbbbccccdddd',
  };
  const consoles = new Map([[consoleA.id, consoleA], [consoleB.id, consoleB]]);
  let onlineMap = { [consoleA.id]: true, [consoleB.id]: true };

  const fakeBindingStore = {
    hasAnyBinding: () => true,
    isBound: id => consoles.has(id),
    getConsole: id => consoles.get(id) || null,
    getDeviceToken: id => (consoles.has(id) ? `tok_${id}` : null),
    listConsoles: () => [...consoles.values()],
    verifyConsoleSession: async id => (onlineMap[id]
      ? { ok: true, status: 200, consoleName: consoles.get(id)?.name }
      : { ok: false, status: 502, offline: true, error: '目标电脑离线，正在自动重连' }),
  };

  const createdViews = [];
  class FakeWebContentsView {
    constructor() {
      this.visible = false;
      this.bounds = null;
      this.currentUrl = '';
      this.loadCalls = 0;
      this.listeners = new Map();
      this.webContents = {
        loadURL: async url => {
          this.loadCalls += 1;
          this.currentUrl = url;
          for (const fn of this.listeners.get('did-finish-load') || []) fn();
        },
        getURL: () => this.currentUrl,
        on: (ev, fn) => {
          if (!this.listeners.has(ev)) this.listeners.set(ev, []);
          this.listeners.get(ev).push(fn);
        },
        setWindowOpenHandler() {},
        isDestroyed: () => false,
        send() {},
        destroy() {},
      };
      createdViews.push(this);
    }
    setVisible(v) { this.visible = Boolean(v); }
    setBounds(b) { this.bounds = { ...b }; }
  }

  const fakeWin = {
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 840 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const fakeElectron = {
    WebContentsView: FakeWebContentsView,
    session: {
      fromPartition: () => ({ protocol: { handle() {} }, on() {} }),
    },
  };

  const tabManager = createTabManager({
    bindingStore: fakeBindingStore,
    electron: fakeElectron,
    getMainWindow: () => fakeWin,
    preloadPath: path.join(DESKTOP_SRC_DIR, 'preload.mjs'),
    canAccess: () => true,
  });

  // 分别验收自有域名标签页与官方通道标签页：断连时均保持已加载视图可见（不白屏、不重刷冲掉草稿），顶部下移留出非阻塞重连横幅
  for (const target of [consoleA, consoleB]) {
    const tab = tabManager.openTab(target.id);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(tab.view.visible, true);
    assert.equal(tab.hasLoaded, true);
    const onlineTopY = tab.view.bounds.y;
    const loadsBeforeOffline = tab.view.loadCalls;

    onlineMap[target.id] = false;
    await tabManager.probeTab(target.id);
    assert.equal(tab.status, 'offline');
    assert.equal(tab.view.visible, true, `${target.name} 断连时原视图必须保持可见，绝不隐藏或变白屏`);
    assert.ok(tab.view.bounds.y > onlineTopY, `${target.name} 断连时顶部必须下移展示非阻塞重连横幅`);
    assert.equal(tab.view.loadCalls, loadsBeforeOffline, '断连与自动重连期间不得重置已加载 DOM 销毁草稿');

    // 即使在已加载页面期间收到瞬时 did-fail-load 事件，也绝不清空已加载视图
    onlineMap[target.id] = true;
    await tabManager.reconnectTab(target.id);
    assert.equal(tab.status, 'online');
    assert.equal(tab.view.visible, true);
    assert.equal(tab.view.bounds.y, onlineTopY);
    assert.equal(tab.view.loadCalls, loadsBeforeOffline, '已加载标签恢复在线时无损保留原页面与草稿，不整页硬刷');
  }
});

test('设计基线 Surface 3（official-app-vpn-connect）主 verifier 核验通过', async t => {
  const evidenceDir = makeTempDir('surface3-verify-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { manifest } = loadDesignManifest({
    projectRoot: REPO_ROOT,
    manifestPath: 'docs/design/2026-12-17-app-reliability-and-vpn/design-manifest.json',
  });
  const result = await verifyDesignSurface({
    worktree: REPO_ROOT,
    evidenceDir,
    contract: { surfaceIds: ['official-app-vpn-connect'] },
    designBaseline: { manifest },
  });
  assert.equal(result.ok, true, `Surface 3 verifier 未通过: ${JSON.stringify(result.checks)}`);
});
