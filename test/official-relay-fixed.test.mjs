import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createConsoleServer } from '../src/server.mjs';
import { OFFICIAL_VPN_RELAY_ORIGIN } from '../src/app-vpn.mjs';
import { createVpnServiceServer } from '../vpn-service/src/server.mjs';
import { parseBindPayload } from '../src/device-auth.mjs';

function makeTempDir(t, prefix = 'official-relay-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function closeServer(server) {
  return new Promise(resolve => {
    if (!server) return resolve();
    try {
      server.closeAllConnections?.();
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function writeMinimalRules(root) {
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {},
    rules: [],
  }));
  return rulesFile;
}

function makeFakeHostFactory(calls) {
  return opts => {
    let running = false;
    const record = {
      relayOrigin: opts.relayOrigin,
      consolePort: opts.consolePort,
      started: 0,
      stopped: 0,
    };
    calls.push(record);
    return {
      async start() {
        running = true;
        record.started += 1;
        return this.getStatus();
      },
      async stop() {
        running = false;
        record.stopped += 1;
      },
      getStatus() {
        return {
          running,
          peerId: 'peer_0123456789abcdef01234567',
          consoleId: 'con_0123456789abcdef',
          hostPubKeyFp: '0123456789abcdef0123456789abcdef',
          relayOrigin: opts.relayOrigin,
          relayConnected: Boolean(running && opts.relayOrigin),
          lanOrigin: running ? 'http://127.0.0.1:41999' : null,
        };
      },
      createThreeWayBinding(source) {
        return opts.deviceAuth.createBinding(source, {
          vpn: {
            route: opts.relayOrigin,
            peerId: 'peer_0123456789abcdef01234567',
            fp: '0123456789abcdef0123456789abcdef',
          },
        });
      },
      issueTicket() {
        return 'v1.fake.ticket';
      },
    };
  };
}

test('本机 Mac 获取一次性绑定码不依赖中转，跨站与代理转发请求被拒绝', async t => {
  const root = makeTempDir(t);
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'fixture', root, rulesFile: writeMinimalRules(root) }, false);
  const origin = await listen(server);
  t.after(() => closeServer(server));
  const headers = { 'content-type': 'application/json', 'x-console-request': '1' };
  const response = await fetch(`${origin}/api/devices/bindings`, { method: 'POST', headers, body: JSON.stringify({ mode: 'local' }) });
  assert.equal(response.status, 201);
  assert.match((await response.json()).qrPayload, /^autoloop:\/\/bind\?token=[0-9a-f]{64}$/);
  for (const extra of [
    { origin: 'https://evil.example' },
    { 'x-forwarded-for': '203.0.113.9' },
    { 'x-forwarded-host': 'evil.example' },
    { forwarded: 'for=203.0.113.9' },
  ]) {
    const denied = await fetch(`${origin}/api/devices/bindings`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify({ mode: 'local' }),
    });
    assert.equal(denied.status, 403);
  }
});

test('默认服务端固定官方中转地址并支持省略、清空或规范等价地址启用与关闭', async t => {
  const root = makeTempDir(t);
  const rulesFile = writeMinimalRules(root);
  const hostCalls = [];
  const server = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'owner-secret-value',
    sourceKey: 'source-secret-value',
    root,
    rulesFile,
    appVpn: { createHost: makeFakeHostFactory(hostCalls) },
  }, false);
  const consoleUrl = await listen(server);
  t.after(() => closeServer(server));

  const headers = {
    'content-type': 'application/json',
    'x-console-request': '1',
    origin: consoleUrl,
  };

  const vpnBeforeRes = await fetch(`${consoleUrl}/api/devices/vpn`);
  assert.equal(vpnBeforeRes.status, 200);
  const vpnBeforeText = await vpnBeforeRes.text();
  assert.ok(!/owner-secret-value|source-secret-value|PRIVATE KEY/.test(vpnBeforeText));
  const vpnBefore = JSON.parse(vpnBeforeText).vpn;
  assert.equal(vpnBefore.enabled, false);
  assert.equal(vpnBefore.relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(vpnBefore.relayFixed, true);

  const devicesBefore = await (await fetch(`${consoleUrl}/api/devices`)).json();
  assert.equal(devicesBefore.vpn.relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(devicesBefore.vpn.relayFixed, true);

  for (const body of [
    { enabled: true },
    { enabled: true, relayOrigin: '' },
    { enabled: true, relayOrigin: null },
    { enabled: true, relayOrigin: `${OFFICIAL_VPN_RELAY_ORIGIN}/` },
    { enabled: true, relayOrigin: 'HTTPS://RELAY.WESTATEMENT.CN:443/' },
    { enabled: true, relayOrigin: 'wss://relay.westatement.cn' },
  ]) {
    const res = await fetch(`${consoleUrl}/api/devices/vpn`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `合法启用请求应返回 200: ${JSON.stringify(body)}`);
    const payload = await res.json();
    assert.equal(payload.vpn.enabled, true);
    assert.equal(payload.vpn.relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
    assert.equal(payload.vpn.relayFixed, true);
    assert.equal(hostCalls.at(-1).relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
  }

  const persisted = JSON.parse(readFileSync(path.join(root, 'app-vpn.json'), 'utf8'));
  assert.deepEqual(persisted, { enabled: true, relayOrigin: OFFICIAL_VPN_RELAY_ORIGIN });

  const disableRes = await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  const disabled = await disableRes.json();
  assert.equal(disabled.vpn.enabled, false);
  assert.equal(disabled.vpn.relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'app-vpn.json'), 'utf8')).relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
});

test('POST/PUT /api/devices/vpn 拒绝任何更改官方中转地址的请求，不破坏运行状态、不泄露凭据', async t => {
  const root = makeTempDir(t);
  const rulesFile = writeMinimalRules(root);
  const hostCalls = [];
  const server = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'owner-secret-value',
    sourceKey: 'source-secret-value',
    root,
    rulesFile,
    appVpn: { createHost: makeFakeHostFactory(hostCalls) },
  }, false);
  const consoleUrl = await listen(server);
  t.after(() => closeServer(server));

  const headers = {
    'content-type': 'application/json',
    'x-console-request': '1',
    origin: consoleUrl,
  };

  const initRes = await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(initRes.status, 200);
  assert.equal(hostCalls.length, 1);
  const beforeDisk = readFileSync(path.join(root, 'app-vpn.json'), 'utf8');

  const rejectedPayloads = [
    ['POST', { enabled: true, relayOrigin: 'https://evil.example.com' }],
    ['PUT', { enabled: true, relayOrigin: 'https://other-relay.example.com' }],
    ['POST', { enabled: false, relayOrigin: 'https://evil.example.com' }],
    ['POST', { enabled: true, relayOrigin: 'http://127.0.0.1:9999' }],
    ['POST', { enabled: true, relayOrigin: 'https://relay.westatement.cn:8443' }],
    ['POST', { enabled: true, relayOrigin: 'https://relay.westatement.cn/custom' }],
    ['POST', { enabled: true, relayOrigin: 'https://relay.westatement.cn?inject=1' }],
    ['POST', { enabled: true, relayOrigin: 'https://relay.westatement.cn.evil.com' }],
    ['POST', { enabled: true, relayOrigin: ['https://', 'alice', ':', 'dummy-cred-99', '@relay.westatement.cn'].join('') }],
    ['POST', { enabled: true, relayOrigin: 12345 }],
  ];

  for (const [method, body] of rejectedPayloads) {
    const res = await fetch(`${consoleUrl}/api/devices/vpn`, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `${method} ${JSON.stringify(body)} 必须被 400 拒绝`);
    const text = await res.text();
    assert.ok(!/dummy-cred-99|owner-secret-value|source-secret-value/.test(text), '拒绝响应不得回显敏感凭据');
  }

  assert.equal(hostCalls.length, 1);
  assert.equal(hostCalls[0].stopped, 0);
  assert.equal(readFileSync(path.join(root, 'app-vpn.json'), 'utf8'), beforeDisk);
  const statusAfter = (await (await fetch(`${consoleUrl}/api/devices/vpn`)).json()).vpn;
  assert.equal(statusAfter.enabled, true);
  assert.equal(statusAfter.running, true);
  assert.equal(statusAfter.relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
});

test('环境变量、外部配置与旧持久化文件均不得把官方中转改成第三方地址，且保留既有启用状态', async t => {
  const root = makeTempDir(t);
  const rulesFile = writeMinimalRules(root);
  writeFileSync(
    path.join(root, 'app-vpn.json'),
    `${JSON.stringify({ enabled: true, relayOrigin: 'https://stale-custom.example.com' }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const prevEnv = process.env.AUTOLOOP_VPN_RELAY_ORIGIN;
  process.env.AUTOLOOP_VPN_RELAY_ORIGIN = 'https://env-evil.example.com';
  t.after(() => {
    if (prevEnv === undefined) delete process.env.AUTOLOOP_VPN_RELAY_ORIGIN;
    else process.env.AUTOLOOP_VPN_RELAY_ORIGIN = prevEnv;
  });

  const hostCalls = [];
  const server = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root,
    rulesFile,
    vpnRelayOrigin: 'https://cfg-evil.example.com',
    appVpn: {
      relayOrigin: 'https://app-cfg-evil.example.com',
      createHost: makeFakeHostFactory(hostCalls),
    },
  }, false);
  const consoleUrl = await listen(server);
  t.after(() => closeServer(server));

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && hostCalls.length === 0) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(hostCalls.length, 1, '已启用的持久化配置应自动恢复启动');
  assert.equal(hostCalls[0].relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);

  const status = (await (await fetch(`${consoleUrl}/api/devices/vpn`)).json()).vpn;
  assert.equal(status.enabled, true);
  assert.equal(status.relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(status.relayFixed, true);
});

test('真实中转端到端：固定地址启用、拒绝更改不中断连接、重启后既有设备绑定无需重绑持续可用', async t => {
  const consoleRoot = makeTempDir(t, 'official-relay-e2e-console-');
  const vpnDataDir = makeTempDir(t, 'official-relay-e2e-vpn-');
  const pushDataDir = makeTempDir(t, 'official-relay-e2e-push-');
  const rulesFile = writeMinimalRules(consoleRoot);

  const vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const localRelayOrigin = await listen(vpnService.server);
  t.after(() => closeServer(vpnService.server));

  const makeServer = () => createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'owner-secret-e2e',
    sourceKey: 'source-secret-e2e',
    root: consoleRoot,
    rulesFile,
    consoleName: '官方中转固定测试台',
    appVpn: { relayOrigin: localRelayOrigin, lanBindHost: '127.0.0.1' },
  }, false);

  const server1 = makeServer();
  const consoleUrl1 = await listen(server1);
  t.after(() => closeServer(server1));
  const headers1 = { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleUrl1 };

  const enableRes = await fetch(`${consoleUrl1}/api/devices/vpn`, {
    method: 'POST', headers: headers1, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const enabledVpn = (await enableRes.json()).vpn;
  assert.equal(enabledVpn.enabled, true);
  assert.equal(enabledVpn.running, true);
  assert.equal(enabledVpn.relayConnected, true);
  assert.equal(enabledVpn.relayOrigin, localRelayOrigin);
  assert.equal(enabledVpn.relayFixed, true);

  const bindCreate = await (await fetch(`${consoleUrl1}/api/devices/bindings`, {
    method: 'POST', headers: headers1, body: JSON.stringify({ mode: 'remote' }),
  })).json();
  assert.equal(bindCreate.vpnRoute, localRelayOrigin);
  const parsed = parseBindPayload(bindCreate.backupCode);
  assert.equal(parsed.route, localRelayOrigin);

  const bindRes = await fetch(`${localRelayOrigin}/v1/relay/${parsed.peerId}/api/mobile/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-install-id': 'inst_existing_01', 'x-vpn-peer-fp': parsed.fp },
    body: JSON.stringify({ token: bindCreate.backupCode, deviceInstallId: 'inst_existing_01', name: '既有手机设备', platform: 'Android' }),
  });
  assert.equal(bindRes.status, 201);
  const bound = await bindRes.json();
  assert.equal(bound.vpnRoute, localRelayOrigin);
  assert.match(bound.deviceToken, /^[0-9a-f]{64}$/);
  assert.ok(bound.vpnTicket);

  for (const attempted of ['https://evil.example.com', 'http://127.0.0.1:1']) {
    const denyRes = await fetch(`${consoleUrl1}/api/devices/vpn`, {
      method: 'POST', headers: headers1, body: JSON.stringify({ enabled: true, relayOrigin: attempted }),
    });
    assert.equal(denyRes.status, 400, `固定模式下不得更改为 ${attempted}`);
  }

  const probeHeaders = { 'x-device-install-id': 'inst_existing_01', 'x-vpn-ticket': bound.vpnTicket, 'x-device-token': bound.deviceToken };
  const sess1 = await fetch(`${localRelayOrigin}/v1/relay/${bound.peerId}/api/mobile/session?probe=1`, { headers: probeHeaders });
  assert.equal(sess1.status, 200);
  assert.equal((await sess1.json()).consoleName, '官方中转固定测试台');

  await closeServer(server1);
  writeFileSync(
    path.join(consoleRoot, 'app-vpn.json'),
    `${JSON.stringify({ enabled: true, relayOrigin: 'https://tampered-on-disk.example.com' }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const server2 = makeServer();
  const consoleUrl2 = await listen(server2);
  t.after(() => closeServer(server2));

  const waitDeadline = Date.now() + 4000;
  let vpnAfter = null;
  while (Date.now() < waitDeadline) {
    vpnAfter = (await (await fetch(`${consoleUrl2}/api/devices/vpn`)).json()).vpn;
    if (vpnAfter.relayConnected) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(vpnAfter.enabled, true);
  assert.equal(vpnAfter.relayConnected, true);
  assert.equal(vpnAfter.relayOrigin, localRelayOrigin);
  assert.equal(vpnAfter.peerId, enabledVpn.peerId);
  assert.equal(vpnAfter.consoleId, enabledVpn.consoleId);
  assert.equal(vpnAfter.hostPubKeyFp, enabledVpn.hostPubKeyFp);

  const sess2 = await fetch(`${localRelayOrigin}/v1/relay/${bound.peerId}/api/mobile/session?probe=1`, { headers: probeHeaders });
  assert.equal(sess2.status, 200);
  assert.equal((await sess2.json()).consoleName, '官方中转固定测试台');

  const devicesText = await (await fetch(`${consoleUrl2}/api/devices`)).text();
  assert.ok(!devicesText.includes(bound.deviceToken));
  assert.ok(!/owner-secret-e2e|source-secret-e2e|PRIVATE KEY/.test(devicesText));
  const devicesAfter = JSON.parse(devicesText);
  assert.equal(devicesAfter.devices.length, 1);
  assert.equal(devicesAfter.devices[0].name, '既有手机设备');
  assert.equal(devicesAfter.devices[0].status, 'authorized');
});
