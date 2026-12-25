import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { loadDesignBaseline } from '../src/design-baseline.mjs';
import { validateDesignEvidence } from '../src/design-verify.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import {
  parseAndroidBindTarget,
  androidBindingNeedsMigration,
  createConsoleRegistry,
  CONSOLES_KEY,
  CURRENT_CONSOLE_KEY,
} from '../mobile/app/www/shell.mjs';
import { createMobileVpnTransport } from '../mobile/src/features/vpn-bind/index.mjs';

test('官方通道错误不回显绑定码，并区分过期、已用、无效与网络失败', async () => {
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=fixture&token=${'a'.repeat(64)}`;
  for (const [status, expected] of [[400, '无效'], [409, '已使用'], [410, '已过期'], [503, '无法连接']]) {
    const transport = createMobileVpnTransport({
      fetchImpl: async () => new Response(JSON.stringify({ error: code }), { status }),
    });
    await assert.rejects(
      transport.bindWithBackupOrQr({ payloadText: code }),
      error => error.message.includes(expected) && !error.message.includes(code),
    );
  }
  const usedBridge = createMobileVpnTransport({
    bridge: { bindOfficialCode: async () => { throw Object.assign(new Error(code), { code: 'BINDING_ALREADY_USED' }); } },
  });
  await assert.rejects(
    usedBridge.bindWithBackupOrQr({ payloadText: code }),
    error => error.message.includes('已使用') && !error.message.includes(code),
  );
  const expiredStatusBridge = createMobileVpnTransport({
    bridge: { bindOfficialCode: async () => { throw Object.assign(new Error(`绑定失败（410）：${code}`), { code: 'BIND_FAILED' }); } },
  });
  await assert.rejects(
    expiredStatusBridge.bindWithBackupOrQr({ payloadText: code }),
    error => error.message.includes('已过期') && !error.message.includes(code),
  );
});

test('Android 新绑定只接受完整官方绑定码并拒绝旧域名及裸令牌（兼容 Chromium 128/159 URL 解析）', () => {
  const token = 'a'.repeat(64);
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`;
  const malformedList = [
    'invalid',
    `autoloop://bind:1234/evil?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`,
    `autoloop://bind:1234?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`,
    `autoloop://bind/evil?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`,
    `autoloop://bind/?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`,
    `autoloop://alice@bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`,
    `${code}#extra`,
    `${code}&extra=1`,
    `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&token=${token}&token=${token}`,
  ];
  const verifySuite = () => {
    const parsed = parseAndroidBindTarget(code);
    assert.equal(parsed.kind, 'official-vpn');
    assert.equal(parsed.route, 'https://relay.example');
    assert.equal(parsed.peerId, 'peer1');
    assert.equal(parsed.fp, 'abcdef');
    assert.equal(parsed.token, token);
    for (const bad of [token, `autoloop://bind?token=${token}`, `https://old.example/mobile/#bind=${token}`]) {
      assert.throws(() => parseAndroidBindTarget(bad), error => error.code === 'BIND_REQUIRES_REISSUE');
    }
    for (const malformed of malformedList) {
      assert.throws(() => parseAndroidBindTarget(malformed), error => error.code === 'INVALID_BIND');
    }
  };
  verifySuite();

  // 模拟 Chromium 128 对非 special scheme (autoloop:) 的 opaque-path 解析：host 为空，pathname 为 //bind。
  const RealURL = globalThis.URL;
  class Chromium128URL {
    constructor(input, base) {
      const str = String(input);
      if (base === undefined && /^autoloop:/i.test(str)) {
        const real = new RealURL(str);
        const rest = str.replace(/[\t\r\n]/g, '').slice('autoloop:'.length);
        const hashIdx = rest.indexOf('#');
        const beforeHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
        const queryIdx = beforeHash.indexOf('?');
        this.protocol = 'autoloop:';
        this.username = '';
        this.password = '';
        this.host = '';
        this.hostname = '';
        this.port = '';
        this.origin = 'null';
        this.pathname = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
        this.search = real.search;
        this.searchParams = real.searchParams;
        this.hash = real.hash;
        this.href = `autoloop:${this.pathname}${this.search}${this.hash}`;
        return;
      }
      return new RealURL(input, base);
    }
  }
  globalThis.URL = Chromium128URL;
  try {
    verifySuite();
  } finally {
    globalThis.URL = RealURL;
  }
});

test('QrPixels 原生解码器接受严格四参数官方码并拒绝多余、重复或变形参数', t => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const candidates = [
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin') : null,
    '/opt/homebrew/opt/openjdk/bin',
    '/opt/homebrew/opt/openjdk@17/bin',
    '/usr/local/opt/openjdk/bin',
    '',
  ].filter(v => v !== null);
  const jdkBin = candidates.find(bin => {
    const javac = bin ? path.join(bin, 'javac') : 'javac';
    const java = bin ? path.join(bin, 'java') : 'java';
    return spawnSync(javac, ['-version'], { encoding: 'utf8' }).status === 0
      && spawnSync(java, ['-version'], { encoding: 'utf8' }).status === 0;
  });
  if (jdkBin === undefined) {
    assert.ok(!process.env.CI, 'CI requires a JDK to execute QrPixels behavior tests');
    return t.skip('JDK unavailable; QrPixels JVM behavior not verified');
  }
  const javacCmd = jdkBin ? path.join(jdkBin, 'javac') : 'javac';
  const javaCmd = jdkBin ? path.join(jdkBin, 'java') : 'java';
  const tempRoot = path.join(repoRoot, '.tmp');
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tempRoot, 'qrpixels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stubs = {
    'com/google/zxing/BarcodeFormat.java': 'package com.google.zxing; public enum BarcodeFormat { QR_CODE }',
    'com/google/zxing/DecodeHintType.java': 'package com.google.zxing; public enum DecodeHintType { TRY_HARDER }',
    'com/google/zxing/NotFoundException.java': 'package com.google.zxing; public final class NotFoundException extends Exception { public static final NotFoundException INSTANCE = new NotFoundException(); }',
    'com/google/zxing/LuminanceSource.java': 'package com.google.zxing; public class LuminanceSource { public LuminanceSource invert() { return this; } }',
    'com/google/zxing/RGBLuminanceSource.java': 'package com.google.zxing; public final class RGBLuminanceSource extends LuminanceSource { public RGBLuminanceSource(int w, int h, int[] p) {} }',
    'com/google/zxing/Binarizer.java': 'package com.google.zxing; public class Binarizer {}',
    'com/google/zxing/common/BitMatrix.java': 'package com.google.zxing.common; public final class BitMatrix { public boolean get(int x, int y) { return false; } }',
    'com/google/zxing/common/HybridBinarizer.java': 'package com.google.zxing.common; import com.google.zxing.*; public final class HybridBinarizer extends Binarizer { public HybridBinarizer(LuminanceSource s) {} }',
    'com/google/zxing/qrcode/QRCodeWriter.java': 'package com.google.zxing.qrcode; import com.google.zxing.BarcodeFormat; import com.google.zxing.common.BitMatrix; public final class QRCodeWriter { public BitMatrix encode(String c, BarcodeFormat f, int w, int h) { return new BitMatrix(); } }',
    'com/google/zxing/BinaryBitmap.java': 'package com.google.zxing; public final class BinaryBitmap { public BinaryBitmap(Binarizer b) {} }',
    'com/google/zxing/Result.java': 'package com.google.zxing; public final class Result { private final String text; public Result(String t) { this.text = t; } public String getText() { return text; } }',
    'org/junit/Test.java': 'package org.junit; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) public @interface Test {}',
    'org/junit/Assert.java': 'package org.junit; public class Assert { public static void assertEquals(Object a, Object b) {} public static void assertEquals(long a, long b) {} public static void assertFalse(boolean c) {} public static void fail(String m) {} }',
    'com/google/zxing/multi/qrcode/QRCodeMultiReader.java': `package com.google.zxing.multi.qrcode;
import com.google.zxing.*;
import java.util.Map;
public final class QRCodeMultiReader {
  public static String[] NEXT = new String[0];
  public Result[] decodeMultiple(BinaryBitmap img, Map<DecodeHintType, ?> hints) throws NotFoundException {
    if (NEXT.length == 0) throw NotFoundException.INSTANCE;
    Result[] out = new Result[NEXT.length];
    for (int i = 0; i < NEXT.length; i++) out[i] = new Result(NEXT[i]);
    return out;
  }
}`,
    'QrPixelsHarness.java': `import com.google.zxing.multi.qrcode.QRCodeMultiReader;
import cool.autoloop.console.scan.QrPixels;
public final class QrPixelsHarness {
  public static void main(String[] args) {
    QRCodeMultiReader.NEXT = args;
    try {
      System.out.print("OK:" + QrPixels.decode(new int[]{0}, 1, 1));
    } catch (QrPixels.ScanFailure e) {
      System.out.print("ERR:" + e.code);
    }
  }
}`,
    'cool/autoloop/console/scan/QrImageSize.java': readFileSync(
      path.join(repoRoot, 'mobile/app/native/java/cool/autoloop/console/scan/QrImageSize.java'),
      'utf8',
    ),
    'cool/autoloop/console/scan/QrPixels.java': readFileSync(
      path.join(repoRoot, 'mobile/app/native/java/cool/autoloop/console/scan/QrPixels.java'),
      'utf8',
    ),
    'cool/autoloop/console/scan/QrPixelsTest.java': readFileSync(
      path.join(repoRoot, 'mobile/app/native/test/cool/autoloop/console/scan/QrPixelsTest.java'),
      'utf8',
    ),
  };
  const files = Object.entries(stubs).map(([rel, src]) => {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, src);
    return file;
  });
  const compiled = spawnSync(javacCmd, ['-encoding', 'UTF-8', '-d', dir, ...files], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(compiled.status, 0, `javac failed: ${compiled.stderr}`);

  const runDecode = (...qrTexts) => {
    const res = spawnSync(javaCmd, ['-cp', dir, 'QrPixelsHarness', ...qrTexts], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout;
  };
  const tokA = 'a'.repeat(64);
  const tokB = 'b'.repeat(64);
  const official = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${tokA}`;
  for (const valid of [
    official,
    `autoloop://bind?token=${tokA}&fp=abcdef&peer=peer1&route=https%3A%2F%2Frelay.example`,
    `autoloop://bind?route=wss%3A%2F%2Frelay.example%3A8443&peer=peer1&fp=abcdef&token=${tokA}`,
    `autoloop://bind?route=http%3A%2F%2F127.0.0.1%3A50761&peer=peer1&fp=abcdef&token=${tokA}`,
    `  ${official}  `,
  ]) {
    assert.equal(runDecode(valid), `OK:${valid}`);
  }
  assert.equal(runDecode('https://example.invalid/', official), `OK:${official}`);
  assert.equal(runDecode(official, `autoloop://bind?token=${tokB}`), 'ERR:AMBIGUOUS');
  assert.equal(runDecode(official, `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer2&fp=abcdef&token=${tokB}`), 'ERR:AMBIGUOUS');
  assert.equal(runDecode(), 'ERR:NO_QR');

  for (const bad of [
    `${official}&extra=1`,
    `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&token=${tokA}&token=${tokB}`,
    `${official}&token=${tokB}`,
    `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&token=${tokA}`,
    `autoloop://bind:1234?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${tokA}`,
    `autoloop://bind/evil?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${tokA}`,
    `autoloop://alice@bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${tokA}`,
    `${official}#extra`,
    `autoloop://bind?route=http%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${tokA}`,
    `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=%20&fp=abcdef&token=${tokA}`,
    `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=%61${'a'.repeat(63)}`,
  ]) {
    assert.equal(runDecode(bad), 'ERR:INVALID_BIND', `expected INVALID_BIND for ${bad}`);
  }
});

test('旧域名记录需重新绑定但保留原有记录与凭证，官方记录无需迁移', async () => {
  assert.equal(androidBindingNeedsMigration({ origin: 'https://old.example' }), true);
  assert.equal(androidBindingNeedsMigration({ origin: 'https://relay.example', peerId: 'peer1' }), false);
  const data = new Map([
    [CONSOLES_KEY, JSON.stringify([{ origin: 'https://old.example', name: '旧控制台' }])],
    [CURRENT_CONSOLE_KEY, 'https://old.example'],
    ['old.example:device-token', 'existing-token'],
  ]);
  const registry = createConsoleRegistry({
    storage: {
      get: async key => data.get(key),
      set: async (key, value) => data.set(key, value),
      remove: async key => data.delete(key),
    },
  });
  await registry.load();
  assert.equal(androidBindingNeedsMigration(registry.currentEntry()), true);
  assert.equal(await registry.tokenStoreFor('https://old.example').get(), 'existing-token');
  assert.equal(JSON.parse(data.get(CONSOLES_KEY))[0].name, '旧控制台');
});

test('Android 绑定界面不展示控制台地址，保留六位码、扫码和绑定码', () => {
  const html = readFileSync(new URL('../mobile/app/www/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="base-url"[^>]*hidden/);
  for (const id of ['bind-tab-wifi', 'bind-tab-remote', 'wifi-pair-code', 'wifi-pair-submit', 'paste-bind-submit', 'scan-bind', 'album-bind', 'bind-payload', 'bind-submit']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
});

test('Android 页面官方码粘贴、扫码与同 Wi-Fi 连续配对均调用原生通道，旧码不会发起绑定', async t => {
  let browser;
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { browser = await chromium.launch(options); break; } catch { /* try next */ }
  }
  if (!browser) return t.skip('未安装 Chromium/Chrome');
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1' });
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
  await context.addInitScript(() => {
    window.AutoloopConsoleStorage = {
      nativeGet: async ({ key }) => ({ value: sessionStorage.getItem(`__st_${key}`) }),
      nativeSet: async ({ key, value }) => { sessionStorage.setItem(`__st_${key}`, value); return { ok: true }; },
      nativeRemove: async ({ key }) => { sessionStorage.removeItem(`__st_${key}`); return { ok: true }; },
      nativeSessionGet: async () => ({ unlocked: sessionStorage.getItem('__st_unlocked') === '1' }),
      nativeSessionSet: async ({ unlocked }) => { sessionStorage.setItem('__st_unlocked', unlocked ? '1' : '0'); return { ok: true }; },
    };
    window.__bindCalls = [];
    const readWifiState = () => JSON.parse(sessionStorage.getItem('__wifi_state') || '{"discoverCount":0,"pairs":[]}');
    const writeWifiState = value => sessionStorage.setItem('__wifi_state', JSON.stringify(value));
    const wifiTargets = [
      { found: true, host: '192.168.1.2', tcpPort: 50001, consoleName: '主机一' },
      { found: true, host: '192.168.1.9', tcpPort: 50002, consoleName: '主机二' },
    ];
    window.__readWifiState = readWifiState;
    window.AutoloopVpn = {
      bindOfficialCode: async input => {
        window.__bindCalls.push(input);
        return { deviceToken: 'fixture-device', peerId: 'peer1' };
      },
      discoverWifi: async () => {
        const st = readWifiState();
        const target = wifiTargets[Math.min(st.discoverCount, wifiTargets.length - 1)];
        st.discoverCount += 1;
        writeWifiState(st);
        return { ...target };
      },
      exchangeWifiPair: async input => {
        const st = readWifiState();
        st.pairs.push(input);
        writeWifiState(st);
        return {
          deviceToken: `fixture-wifi-${st.pairs.length}`,
          peerId: `wifi-peer-${st.pairs.length}`,
          vpnRoute: 'https://relay.example',
        };
      },
    };
    window.Capacitor = {};
    window.AutoloopBiometric = { verify: async () => true };
    window.AutoloopQrScan = {
      startCamera: async () => ({ text: window.__scannedCode }),
      pickImage: async () => ({ text: window.__scannedCode }),
    };
  });

  const page = await context.newPage();
  await page.goto(`${origin}/mobile/`);
  await page.locator('#bind-tab-remote').click();
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${'a'.repeat(64)}`;
  await page.locator('#bind-payload').fill(`https://old.example/mobile/#bind=${'b'.repeat(64)}`);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('旧版绑定码'));
  // atomic-ok: 页面内一次性读取原生桥调用计数，不跨节点操作。
  assert.equal(await page.evaluate(() => window.__bindCalls.length), 0);
  await page.locator('#bind-payload').fill(code);
  await page.locator('#paste-bind-submit').click();
  await page.waitForFunction(() => window.__bindCalls.length === 1);
  // atomic-ok: 页面内一次性读取原生桥调用记录，不跨节点操作。
  assert.equal(await page.evaluate(() => window.__bindCalls[0].bindCode), code);
  // atomic-ok: 页面内一次性测量视口宽度，不跨节点操作。
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  const scanner = await context.newPage();
  await scanner.goto(`${origin}/mobile/`);
  // atomic-ok: 页面只写入扫描夹具的内存值，避免定时重建期间读取已摘除节点。
  await scanner.evaluate(value => { window.__scannedCode = value; }, code);
  await scanner.locator('#bind-tab-remote').click();
  await scanner.locator('#scan-bind').click();
  await scanner.waitForFunction(() => window.__bindCalls.length === 1);
  // atomic-ok: 页面内一次性读取原生桥调用记录，不跨节点操作。
  assert.equal(await scanner.evaluate(() => window.__bindCalls[0].bindCode), code);

  const album = await context.newPage();
  await album.goto(`${origin}/mobile/`);
  // atomic-ok: 页面只写入相册夹具的内存值，避免定时重建期间读取已摘除节点。
  await album.evaluate(value => { window.__scannedCode = value; }, code);
  await album.locator('#bind-tab-remote').click();
  await album.locator('#album-bind').click();
  await album.waitForFunction(() => window.__bindCalls.length === 1);
  // atomic-ok: 页面内一次性读取原生桥调用记录，不跨节点操作。
  assert.equal(await album.evaluate(() => window.__bindCalls[0].bindCode), code);

  const wifi = await context.newPage();
  await wifi.goto(`${origin}/mobile/`);
  await wifi.locator('#wifi-pair-code').fill('12 34');
  await wifi.locator('#wifi-pair-submit').click();
  await wifi.waitForFunction(() => document.getElementById('bind-status').textContent.includes('6 位对位码'));
  // atomic-ok: 页面内一次性读取 Wi-Fi 扫描计数，不跨节点操作。
  assert.equal(await wifi.evaluate(() => window.__readWifiState().discoverCount), 0);
  assert.equal(await wifi.locator('#wifi-discover-btn').isVisible(), true);
  assert.equal(await wifi.locator('#wifi-discover-btn').textContent(), '查找控制台');
  await wifi.locator('#wifi-discover-btn').click();
  await wifi.waitForFunction(() => document.getElementById('wifi-discover-status').textContent.includes('主机一'));
  await wifi.locator('#wifi-pair-code').fill('123 456');
  await wifi.locator('#wifi-pair-submit').click();
  await wifi.waitForFunction(() => window.__readWifiState().pairs.length === 1);
  // atomic-ok: 页面内一次性读取首次 Wi-Fi 配对参数，不跨节点操作。
  assert.deepEqual(await wifi.evaluate(() => {
    const st = window.__readWifiState();
    return {
      discoverCount: st.discoverCount,
      pairCode: st.pairs[0].pairCode,
      host: st.pairs[0].host,
      tcpPort: st.pairs[0].tcpPort,
    };
  }), { discoverCount: 1, pairCode: '123456', host: '192.168.1.2', tcpPort: 50001 });

  // 第二次添加控制台：解锁进入主界面后点添加，不得复用第一次缓存的 host/tcpPort。
  await wifi.locator('#unlock').click();
  await wifi.locator('#app-main').waitFor({ state: 'visible' });
  // atomic-ok: 页面内调用控制台添加入口回到绑定卡，不跨节点操作。
  await wifi.evaluate(() => window.AutoloopHooks.consoles.addConsole());
  await wifi.locator('#wifi-pair-code').fill('654 321');
  await wifi.locator('#wifi-pair-submit').click();
  await wifi.waitForFunction(() => window.__readWifiState().pairs.length === 2);
  // atomic-ok: 页面内一次性读取第二次 Wi-Fi 配对参数，不跨节点操作。
  assert.deepEqual(await wifi.evaluate(() => {
    const st = window.__readWifiState();
    return {
      discoverCount: st.discoverCount,
      pairCode: st.pairs[1].pairCode,
      host: st.pairs[1].host,
      tcpPort: st.pairs[1].tcpPort,
    };
  }), { discoverCount: 2, pairCode: '654321', host: '192.168.1.9', tcpPort: 50002 });

  const stale = await context.newPage();
  await stale.goto(`${origin}/mobile/`);
  // atomic-ok: stale 是页面对象，直接设置测试桥。
  await stale.evaluate(() => {
    let count = 0;
    window.AutoloopVpn.discoverWifi = async () => {
      count += 1;
      if (count === 1) return { found: true, host: '192.168.1.10', tcpPort: 50010, consoleName: '旧主机' };
      if (count === 2) return { found: false };
      return { found: true, host: '192.168.1.11', tcpPort: 50011, consoleName: '新主机' };
    };
  });
  await stale.locator('#wifi-discover-btn').click();
  await stale.waitForFunction(() => document.getElementById('wifi-discover-status').textContent.includes('旧主机'));
  await stale.locator('#wifi-discover-btn').click();
  await stale.waitForFunction(() => document.getElementById('wifi-discover-status').textContent.includes('未发现'));
  await stale.locator('#wifi-pair-code').fill('123456');
  await stale.locator('#wifi-pair-submit').click();
  await stale.waitForFunction(() => window.__readWifiState().pairs.length === 1);
  // atomic-ok: stale 是页面对象，读取测试桥调用记录。
  assert.equal(await stale.evaluate(() => window.__readWifiState().pairs[0].host), '192.168.1.11');

  const switched = await context.newPage();
  await switched.goto(`${origin}/mobile/`);
  // atomic-ok: switched 是页面对象，直接设置测试桥。
  await switched.evaluate(() => {
    let count = 0;
    window.AutoloopVpn.discoverWifi = () => {
      count += 1;
      if (count === 1) return new Promise(resolve => { window.__finishWifiScan = resolve; });
      return Promise.resolve({ found: true, host: '192.168.1.21', tcpPort: 50021 });
    };
  });
  await switched.locator('#wifi-discover-btn').click();
  await switched.waitForFunction(() => typeof window.__finishWifiScan === 'function');
  assert.equal(await switched.locator('#wifi-pair-submit').isDisabled(), true);
  await switched.locator('#bind-tab-remote').click();
  await switched.locator('#bind-tab-wifi').click();
  // atomic-ok: switched 是页面对象，释放测试桥中的等待。
  await switched.evaluate(() => window.__finishWifiScan({ found: true, host: '192.168.1.20', tcpPort: 50020, consoleName: '过期主机' }));
  await switched.waitForFunction(() => !document.getElementById('wifi-discover-btn').disabled);
  assert.equal(await switched.locator('#wifi-discover-status').textContent(), '');
  await switched.locator('#wifi-pair-code').fill('123456');
  await switched.locator('#wifi-pair-submit').click();
  await switched.waitForFunction(() => window.__readWifiState().pairs.length === 1);
  // atomic-ok: switched 是页面对象，读取测试桥调用记录。
  assert.equal(await switched.evaluate(() => window.__readWifiState().pairs[0].host), '192.168.1.21');
});

test('Android 绑定保留无系统锁自动解锁（#1310），有系统锁仍停在验证卡', async t => {
  let browser;
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { browser = await chromium.launch(options); break; } catch { /* try next */ }
  }
  if (!browser) return t.skip('未安装 Chromium/Chrome');
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [] }));
  const deviceAuth = createDeviceStore();
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1', deviceAuth });
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });

  const bindCodeFor = peer => deviceAuth.createBinding('admin', {
    vpn: { route: origin, peerId: peer, fp: `fp-${peer}` },
  }).qrPayload;

  for (const unprotected of [true, false]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
    await context.addInitScript(isUnprotected => {
      let token = null;
      window.AutoloopSecureStorage = {
        get: async () => token,
        set: async v => { token = v; },
        remove: async () => { token = null; },
      };
      window.AutoloopBiometric = {
        isUnprotected: async () => isUnprotected,
        verify: async () => true,
      };
    }, unprotected);
    const page = await context.newPage();
    await page.route('**/v1/relay/**/api/mobile/**', async intercepted => {
      const url = new URL(intercepted.request().url());
      url.pathname = url.pathname.replace(/^\/v1\/relay\/[^/]+/, '');
      await intercepted.fallback({ url: url.toString() });
    });
    await page.goto(`${origin}/mobile/`);
    await page.locator('#bind-tab-remote').click();
    await page.locator('#bind-payload').fill(bindCodeFor(unprotected ? 'nolock' : 'locked'));
    await page.locator('#bind-submit').click();
    if (unprotected) {
      await page.waitForFunction(() => !document.getElementById('app-main').hidden);
    } else {
      await page.waitForFunction(() => !document.getElementById('unlock-card').hidden);
      // atomic-ok: 页面内读取主界面隐藏状态，不跨节点操作。
      assert.equal(await page.evaluate(() => document.getElementById('app-main').hidden), true);
      await page.locator('#unlock').click();
      await page.waitForFunction(() => !document.getElementById('app-main').hidden);
    }
    await context.close();
  }
});

test('设计基线 android-device-bind（2026-12-23 主线收口）主备 verifier 校验通过', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const baseline = loadDesignBaseline({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-23-mainline-closeout/design-manifest.json',
    approvalPath: 'docs/design/2026-12-23-mainline-closeout/design-approval.json',
  });
  const verifier = await import('../docs/design/2026-12-23-mainline-closeout/verifier.mjs');
  const fallback = await import('../docs/design/2026-12-23-mainline-closeout/fallback.mjs');
  const evidenceRoot = mkdtempSync(path.join(tmpdir(), 'android-device-bind-ev-'));
  const contract = { surfaceIds: ['android-device-bind'] };
  const approvedSamples = [{
    surfaceId: 'android-device-bind',
    path: path.join(repoRoot, 'docs/2026-12-22-device-binding-redesign.html'),
  }];
  try {
    for (const [name, mod] of [['primary', verifier], ['fallback', fallback]]) {
      const evidenceDir = path.join(evidenceRoot, name);
      const evidence = await mod.verify({ worktree: repoRoot, evidenceDir, designBaseline: baseline, contract, approvedSamples });
      assert.equal(evidence.ok, true, `${name}: ${JSON.stringify(evidence.checks)}`);
      validateDesignEvidence({ evidence, designBaseline: baseline, contract, nodeId: 'android-binding', evidenceDir });
    }
  } finally {
    rmSync(evidenceRoot, { recursive: true, force: true });
  }
});
