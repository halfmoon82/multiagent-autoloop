import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleRegistry, CONSOLES_KEY, CURRENT_CONSOLE_KEY } from '../mobile/app/www/shell.mjs';
import { renderConsoleList } from '../mobile/app/www/pages/settings.mjs';
import { setLang } from '../mobile/src/core/i18n.mjs';
import { consoleIdForPeer } from '../mobile/src/features/vpn-bind/index.mjs';
import { createPushRegistration } from '../mobile/src/features/push-registration/registration.mjs';
import { parsePushRoute, resolvePushRoute, stashPushRoute, takeStashedPushRoute } from '../mobile/src/features/push-registration/routing.mjs';
import { createPushDispatcher } from '../src/push-dispatch.mjs';
import { buildNodeDoneNotification } from '../mobile/src/features/notifications/index.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_BASE = path.join(REPO_ROOT, '.tmp');

test('console picker translates disconnected status without changing the console name', () => {
  const doc = fakeDoc();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  setLang('en');
  try {
    renderConsoleList(doc.root, {
      consoles: [{ origin: 'http://127.0.0.1:5000', name: '书房主机', peerId: 'peer-a', current: true }],
      currentHint: '当前 · 连不上',
    });
    const nodes = collectNodes(doc.root);
    assert.ok(nodes.some(node => node.textContent === '书房主机'));
    assert.ok(nodes.some(node => node.className === 'console-meta' && node.textContent.includes('Current · Unreachable')));
  } finally {
    setLang('zh');
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async get(k) { return data.get(k) ?? null; },
    async set(k, v) { data.set(k, String(v)); },
    async remove(k) { data.delete(k); },
  };
}

function fakeNode(tag, doc) {
  return {
    tag, className: '', textContent: '', value: '', hidden: false,
    dataset: {}, attrs: {}, children: [], listeners: {},
    classList: { add() {}, remove() {}, toggle() {} },
    get ownerDocument() { return doc; },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    replaceChildren(...kids) { this.children = kids; },
    append(...kids) { this.children.push(...kids); },
    after() {},
    prepend(...kids) { this.children.unshift(...kids); },
    remove() {
      const clear = parent => {
        const idx = parent.children.indexOf(this);
        if (idx >= 0) parent.children.splice(idx, 1);
        for (const kid of parent.children) clear(kid);
      };
      if (doc.root) clear(doc.root);
    },
    focus() {},
    select() {},
    querySelector() { return null; },
    click() { for (const fn of this.listeners.click || []) fn({ stopPropagation() {} }); },
  };
}
function fakeDoc() {
  const doc = { root: null, createElement: tag => fakeNode(tag, doc) };
  doc.root = fakeNode('div', doc);
  return doc;
}
function collectNodes(node, out = []) {
  out.push(node);
  for (const kid of node.children || []) collectNodes(kid, out);
  return out;
}

test('同一个中转地址的两个 peer 独立保存、切换、重启及移除', async () => {
  const storage = memoryStorage();
  const registry = createConsoleRegistry({ storage });
  const origin = 'https://relay.westatement.cn';
  const a = consoleIdForPeer('peer_a');
  const b = consoleIdForPeer('peer_b');
  await registry.load();
  for (const [peerId, token] of [['peer_a', 'token-a'], ['peer_b', 'token-b']]) {
    await registry.addConsole({ base: origin, peerId }, async (_, tokens) => { await tokens.set(token); });
  }
  assert.equal(registry.list().length, 2);
  assert.equal(registry.current(), b);
  assert.equal(await registry.tokenStoreFor(a).get(), 'token-a');
  assert.equal(await registry.tokenStoreFor(b).get(), 'token-b');
  assert.equal(await registry.tokenStoreFor(origin).get(), null, '共用中转地址歧义时按地址读凭证不跨 peer 猜测');
  await registry.selectConsole(a);
  assert.equal(registry.currentEntry().peerId, 'peer_a');
  const restored = createConsoleRegistry({ storage });
  await restored.load();
  assert.equal(restored.current(), a);
  assert.equal(restored.list().filter(c => c.current).length, 1);
  await restored.removeConsole(b);
  assert.equal(await restored.tokenStoreFor(a).get(), 'token-a');
  assert.equal(storage.data.has(`${b}:device-token`), false);
  assert.equal(await restored.tokenStoreFor(b).get(), null);
});

test('设置页列表：共用中转地址时选择、改名与移除均按 consoleId 回传', () => {
  const doc = fakeDoc();
  const origin = 'https://relay.westatement.cn';
  const a = consoleIdForPeer('peer_a');
  const b = consoleIdForPeer('peer_b');
  const selected = [];
  const removed = [];
  const renamed = [];
  renderConsoleList(doc.root, {
    consoles: [
      { origin, peerId: 'peer_a', consoleId: a, name: '家', current: true },
      { origin, peerId: 'peer_b', consoleId: b, name: '公司', current: false },
    ],
    onSelect: id => selected.push(id),
    onRemove: id => removed.push(id),
    onRename: (id, name) => renamed.push([id, name]),
  });
  const picks = collectNodes(doc.root).filter(n => n.dataset.action === 'select-console');
  assert.equal(picks.length, 2);
  picks[1].click();
  assert.deepEqual(selected, [b]);

  const renames = collectNodes(doc.root).filter(n => n.dataset.action === 'rename-console');
  renames[0].click();
  const input = collectNodes(doc.root).find(n => n.tag === 'input');
  input.value = '书房主机';
  collectNodes(doc.root).find(n => n.dataset.action === 'save-console-name').click();
  assert.deepEqual(renamed, [[a, '书房主机']]);

  const removes = collectNodes(doc.root).filter(n => n.dataset.action === 'remove-console');
  removes[1].click();
  removes[1].click();
  assert.deepEqual(removed, [b]);
});

test('中转相同的两个 peer 分别登记推送并按标识路由，旧格式歧义拒绝猜测', async () => {
  const origin = 'https://relay.westatement.cn';
  const consoles = ['peer_a', 'peer_b'].map(peerId => ({ peerId, consoleId: consoleIdForPeer(peerId), origin }));
  const calls = [];
  const registration = createPushRegistration({
    bridge: { start() {}, currentToken: () => 'push-token-fixture' },
    listConsoles: () => consoles,
    tokenFor: async id => id,
    fetchImpl: async (_url, init, entry) => {
      calls.push({ method: init.method, entry, body: init.body ? JSON.parse(init.body) : null });
      return { status: 200 };
    },
  });
  registration.start();
  await registration.idle();
  assert.deepEqual(calls.map(c => c.entry.consoleId), consoles.map(c => c.consoleId));
  assert.deepEqual(calls.map(c => c.body.consoleId), consoles.map(c => c.consoleId));

  await registration.unregister(consoles[1], consoles[1].consoleId);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(calls.at(-1).entry.consoleId, consoles[1].consoleId);

  const targetRoute = parsePushRoute({ consoleOrigin: origin, consoleId: consoles[1].consoleId, route: { page: 'session', sessionId: 's1' } });
  assert.equal(targetRoute.consoleId, consoles[1].consoleId);
  assert.equal(resolvePushRoute({ route: targetRoute, consoles, current: consoles[0].consoleId }).switchTo, consoles[1].consoleId);
  assert.equal(resolvePushRoute({ route: { origin, page: 'session', sessionId: 's1' }, consoles, current: consoles[0].consoleId }).action, 'notice');

  const store = new Map();
  const sessionStore = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
  assert.equal(stashPushRoute(sessionStore, targetRoute, () => 1000), true);
  const taken = takeStashedPushRoute(sessionStore, () => 1500);
  assert.equal(taken.consoleId, consoles[1].consoleId);
  assert.equal(parsePushRoute(taken)?.consoleId, consoles[1].consoleId);
});

test('旧版按地址保存的当前控制台能恢复并转换成 peer 标识', async () => {
  const origin = 'https://relay.westatement.cn';
  const id = consoleIdForPeer('peer_legacy');
  const storage = memoryStorage({
    [CONSOLES_KEY]: JSON.stringify([{ origin, peerId: 'peer_legacy' }]),
    [CURRENT_CONSOLE_KEY]: origin,
    [`${id}:device-token`]: 'legacy-token',
  });
  const registry = createConsoleRegistry({ storage });
  await registry.load();
  assert.equal(registry.current(), id);
  assert.equal(storage.data.get(CURRENT_CONSOLE_KEY), id);
  assert.equal(await registry.tokenStoreFor(id).get(), 'legacy-token');
});

test('重绑失败不影响相同中转地址上的其他 peer，无 peerId 绑定不覆盖已有 peer 凭证', async () => {
  const storage = memoryStorage();
  const registry = createConsoleRegistry({ storage });
  const origin = 'https://relay.westatement.cn';
  const a = consoleIdForPeer('peer_a');
  const b = consoleIdForPeer('peer_b');
  await registry.load();
  await registry.addConsole({ base: origin, peerId: 'peer_a' }, async (_, tokens) => { await tokens.set('token-a'); });
  // 同一地址仅有一个已绑 peer 时，未携带 peerId 的绑定尝试不得改写已有 peer 的凭证键。
  await assert.rejects(
    registry.addConsole({ base: origin }, async (_, tokens) => {
      await tokens.set('wrong-direct-token');
      throw new Error('bind aborted');
    }),
    /bind aborted/,
  );
  assert.equal(await registry.tokenStoreFor(a).get(), 'token-a');

  await registry.addConsole({ base: origin, peerId: 'peer_b' }, async (_, tokens) => { await tokens.set('token-b'); });
  const set = storage.set;
  storage.set = async (key, value) => { if (key === CONSOLES_KEY) throw new Error('disk'); return set(key, value); };
  await assert.rejects(registry.addConsole({ base: origin, peerId: 'peer_a' }, async (_, tokens) => { await tokens.set('new-token'); }));
  assert.equal(await registry.tokenStoreFor(a).get(), 'token-a');
  assert.equal(await registry.tokenStoreFor(b).get(), 'token-b');
  assert.equal(registry.current(), b);
});

test('Android 推送带已登记的控制台 ID 以区分共用中转的主机，未登记设备保持原格式', async () => {
  const huawei = { clientId: 'cid-1', clientSecret: 'hw-client-secret-ABCDEFGHIJKLMNOP', appId: 'app-1', tokenUrl: 'https://oauth.fake/token', apiBase: 'https://push.fake' };
  const sends = [];
  const fetchImpl = async (url, init) => {
    if (url === huawei.tokenUrl) return { status: 200, json: async () => ({ access_token: 'access-1', expires_in: 3600 }) };
    sends.push(JSON.parse(init.body));
    return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
  };
  const consoleId = 'con_0123456789abcdef';
  const dispatcher = createPushDispatcher({
    huawei,
    consoleName: '笔记本',
    listTargets: () => [
      { id: 'peer-dev', pushToken: 'push-token-peer-xxxxxxxx', platform: 'hms', origin: 'https://relay.westatement.cn', consoleId, prefs: { master: true, console: true } },
      { id: 'legacy-dev', pushToken: 'push-token-legacy-xxxxxx', platform: 'hms', origin: 'https://laptop.example.com', prefs: { master: true, console: true } },
    ],
    fetchImpl,
  });
  await dispatcher.dispatch(buildNodeDoneNotification({ runId: 'r1', nodeId: 'n1', advanceId: 'a1', outcome: 'done', summary: '完成', project: '/p/demo', detail: { prUrl: 'https://x/pr/1' } }));
  assert.equal(sends.length, 2);

  const peerMsg = sends[0].message;
  assert.equal(JSON.parse(peerMsg.data).consoleId, consoleId);
  const peerEncoded = /S\.data=([^;]+)/.exec(peerMsg.android.notification.click_action.intent)?.[1];
  assert.equal(JSON.parse(decodeURIComponent(peerEncoded)).consoleId, consoleId);

  const legacyMsg = sends[1].message;
  assert.equal('consoleId' in JSON.parse(legacyMsg.data), false);
  const legacyEncoded = /S\.data=([^;]+)/.exec(legacyMsg.android.notification.click_action.intent)?.[1];
  assert.equal('consoleId' in JSON.parse(decodeURIComponent(legacyEncoded)), false);
});

test('浏览器：同 origin 两 peer 切换及已解锁新增绑定后，目标离线与慢响应均不串显前一台的会话', { timeout: 90000 }, async t => {
  let browser;
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try {
      if (!options.channel && !existsSync(chromium.executablePath())) continue;
      browser = await chromium.launch(options);
      break;
    } catch { /* try next */ }
  }
  if (!browser) return t.skip('未安装 Playwright Chromium，跳过浏览器回归');

  mkdirSync(TMP_BASE, { recursive: true });
  const root = mkdtempSync(path.join(TMP_BASE, 'peer-session-cache-'));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const servers = [];
  t.after(async () => {
    await browser.close();
    for (const srv of servers) await close(srv);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const nowIso = () => new Date().toISOString();
  const mkSession = (id, proj, prompt) => ({
    id, kind: 'scheduling', project: proj, cwd: proj, status: 'idle',
    prompt, createdAt: nowIso(), updatedAt: nowIso(), messages: [], queue: [],
  });
  const startPeerServer = async (label, sessionId, prompt) => {
    const dir = path.join(root, label);
    const proj = path.join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    execFileSync('git', ['init', '-q', proj]);
    const rulesFile = path.join(dir, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
    const deviceAuth = createDeviceStore({ file: path.join(dir, 'device-auth.json') });
    const items = [mkSession(sessionId, proj, prompt)];
    const sessions = {
      async list() { return items.map(item => ({ ...item })); },
      async listArchived() { return []; },
    };
    const server = createConsoleServer({
      hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1',
      root: dir, rulesFile, deviceAuth, projectRoots: [dir], consoleName: label,
    }, sessions);
    servers.push(server);
    return { url: await listen(server), deviceAuth };
  };

  const home = await startPeerServer('HOME', 'sess-home', 'HOME 专属会话');
  const work = await startPeerServer('WORK', 'sess-work', 'WORK 专属会话');
  const offlinePeer = await startPeerServer('OFFLINE', 'sess-offline', 'OFFLINE 专属会话');
  const shellOrigin = home.url;
  const relayOrigin = 'https://relay.example';

  const defer = () => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
  };
  const peerStates = {
    peer_home: { target: home.url, mode: 'online', sessionsGate: null, sessionsHits: 0 },
    peer_work: { target: work.url, mode: 'online', sessionsGate: null, sessionsHits: 0 },
    peer_offline: { target: offlinePeer.url, mode: 'offline', sessionsGate: null, sessionsHits: 0 },
  };

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, bypassCSP: true });
  await context.addInitScript(() => {
    window.Capacitor = {};
    window.AutoloopConsoleStorage = {
      nativeGet: async ({ key }) => ({ value: sessionStorage.getItem(`__cs_${key}`) }),
      nativeSet: async ({ key, value }) => { sessionStorage.setItem(`__cs_${key}`, String(value)); return { ok: true }; },
      nativeRemove: async ({ key }) => { sessionStorage.removeItem(`__cs_${key}`); return { ok: true }; },
      nativeSessionGet: async () => ({ unlocked: sessionStorage.getItem('__cs_unlocked') === '1' }),
      nativeSessionSet: async ({ unlocked }) => { sessionStorage.setItem('__cs_unlocked', unlocked ? '1' : '0'); return { ok: true }; },
    };
    window.AutoloopBiometric = { verify: async () => true };
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  const corsHeaders = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': '*',
  };
  await page.route('https://relay.example/**', async intercepted => {
    const req = intercepted.request();
    if (req.method() === 'OPTIONS') {
      return intercepted.fulfill({ status: 204, headers: corsHeaders, body: '' });
    }
    const u = new URL(req.url());
    const match = /^\/v1\/relay\/([^/]+)(\/api\/mobile\/.*)$/.exec(u.pathname);
    if (!match) return intercepted.abort('connectionrefused');
    const peerId = decodeURIComponent(match[1]);
    const apiPath = match[2];
    const st = peerStates[peerId];
    if (!st) return intercepted.abort('internetdisconnected');
    if (apiPath !== '/api/mobile/bind') {
      if (apiPath.startsWith('/api/mobile/api/sessions')) st.sessionsHits += 1;
      if (st.mode === 'offline') return intercepted.abort('internetdisconnected');
      if (st.sessionsGate && apiPath.startsWith('/api/mobile/api/sessions')) {
        await st.sessionsGate.promise;
      }
    }
    const targetOrigin = new URL(st.target);
    const headers = { ...req.headers(), host: targetOrigin.host, origin: targetOrigin.origin };
    delete headers['content-length'];
    const bodyBuf = req.postDataBuffer();
    const upstream = await fetch(`${st.target}${apiPath}${u.search}`, {
      method: req.method(),
      headers,
      ...(bodyBuf ? { body: bodyBuf } : {}),
    });
    const respBody = Buffer.from(await upstream.arrayBuffer());
    return intercepted.fulfill({
      status: upstream.status,
      headers: {
        ...corsHeaders,
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      },
      body: respBody,
    });
  });

  const makeBindCode = (auth, peerId) => `autoloop://bind?${new URLSearchParams({
    route: relayOrigin,
    peer: peerId,
    fp: `fp-${peerId}`,
    token: auth.createBinding().token,
  })}`;
  const listSessionIds = () => page.evaluate(() => (
    [...document.querySelectorAll('#page-sessions .sessions-items .sessions-item')].map(el => el.dataset.sessionId)
  ));
  const readBannerText = () => page.evaluate(() => (
    document.querySelector('#page-sessions .sessions-banner-text')?.textContent || ''
  ));
  const warmHomeCache = async () => {
    await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
    await page.waitForFunction(() => Boolean(document.querySelector('#page-sessions .sessions-item[data-session-id="sess-home"]')), null, { timeout: 15000 });
    const hasCache = await page.evaluate(origin => Boolean(localStorage.getItem(`autoloop:sessions-cache:v1:${origin}`)), relayOrigin);
    assert.equal(hasCache, true, 'HOME 会话列表应已写入同源缓存');
  };
  const switchToPeerInSettings = async targetLabel => {
    await page.evaluate(() => {
      window.__beforeReload = true;
      window.AutoloopHooks.openSettings();
    });
    await page.waitForFunction(label => (
      [...document.querySelectorAll('#settings-console-list [data-action="select-console"]')]
        .some(btn => (btn.querySelector('.console-name')?.textContent || '').includes(label))
    ), targetLabel);
    await page.evaluate(label => {
      const btn = [...document.querySelectorAll('#settings-console-list [data-action="select-console"]')]
        .find(el => (el.querySelector('.console-name')?.textContent || '').includes(label));
      btn?.click();
    }, targetLabel);
    await page.waitForFunction(() => window.__beforeReload !== true && Boolean(window.AutoloopNav) && document.getElementById('app-main')?.hidden === false, null, { timeout: 15000 });
  };
  const addPeerWhileUnlocked = async (auth, peerId) => {
    const code = makeBindCode(auth, peerId);
    await page.evaluate(() => {
      window.__beforeReload = true;
      window.AutoloopHooks.openSettings();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('#settings-console [data-action="add-console"]')));
    await page.evaluate(() => {
      document.querySelector('#settings-console [data-action="add-console"]')?.click();
    });
    await page.waitForFunction(() => document.getElementById('bind-card')?.hidden === false);
    await page.locator('#bind-tab-remote').click();
    await page.locator('#bind-payload').fill(code);
    await page.locator('#bind-submit').click();
    await page.waitForFunction(() => window.__beforeReload !== true && Boolean(window.AutoloopNav) && document.getElementById('app-main')?.hidden === false, null, { timeout: 15000 });
  };

  // 首绑 HOME 并解锁进入，访问会话页建立同源缓存。
  await page.goto(`${shellOrigin}/mobile/`);
  await page.locator('#bind-tab-remote').click();
  await page.locator('#bind-payload').fill(makeBindCode(home.deviceAuth, 'peer_home'));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('unlock-card')?.hidden === false);
  await page.locator('#unlock').click();
  await page.waitForFunction(() => document.getElementById('app-main')?.hidden === false && (document.getElementById('console-indicator')?.textContent || '').includes('HOME'), null, { timeout: 15000 });
  await warmHomeCache();

  const waitForHits = async (peer, minHits) => {
    const deadline = Date.now() + 10000;
    while (peerStates[peer].sessionsHits < minHits) {
      if (Date.now() > deadline) throw new Error(`${peer} 未收到会话列表请求`);
      await new Promise(r => setTimeout(r, 25));
    }
  };

  // 1) 已解锁时新增绑定 + 目标离线：不得展示前一台 HOME 的会话缓存（首屏即空，且超 15 秒离线宽限后仍空、不挂保活横幅）。
  peerStates.peer_offline.sessionsHits = 0;
  await addPeerWhileUnlocked(offlinePeer.deviceAuth, 'peer_offline');
  await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
  await waitForHits('peer_offline', 1);
  assert.deepEqual(await listSessionIds(), [], '已解锁新增绑定到离线同源 peer 后不得残留 HOME 会话');
  await page.waitForFunction(() => (document.querySelector('#page-sessions .sessions-banner-text')?.textContent || '').includes('自动重试'), null, { timeout: 25000 });
  assert.deepEqual(await listSessionIds(), [], '离线超 15 秒宽限后仍不得显示前一台 HOME 的会话');
  assert.doesNotMatch(await readBannerText(), /上次的列表|显示的是/, '离线同源新 peer 不得走旧主机缓存横幅');
  assert.equal(await page.evaluate(() => document.getElementById('keepalive-banner')?.hidden !== false), true);

  // 切回 HOME 重新预热同源会话缓存。
  await switchToPeerInSettings('HOME');
  await warmHomeCache();

  // 2) 已解锁时新增绑定 + 目标慢响应：返回前不得闪出 HOME 的会话。
  peerStates.peer_work.mode = 'online';
  peerStates.peer_work.sessionsHits = 0;
  peerStates.peer_work.sessionsGate = defer();
  await addPeerWhileUnlocked(work.deviceAuth, 'peer_work');
  await page.waitForFunction(() => (document.getElementById('console-indicator')?.textContent || '').includes('WORK'), null, { timeout: 15000 });
  await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
  await waitForHits('peer_work', 1);
  assert.deepEqual(await listSessionIds(), [], '已解锁新增绑定到慢响应同源 peer 时返回前不得显示 HOME 会话');
  assert.doesNotMatch(await readBannerText(), /上次的列表/, '慢响应同源新 peer 返回前不得显示旧主机缓存水合横幅');
  peerStates.peer_work.sessionsGate.resolve();
  peerStates.peer_work.sessionsGate = null;
  await page.waitForFunction(() => Boolean(document.querySelector('#page-sessions .sessions-item[data-session-id="sess-work"]')), null, { timeout: 15000 });
  assert.deepEqual(await listSessionIds(), ['sess-work']);

  // 切回 HOME 再次预热缓存。
  await switchToPeerInSettings('HOME');
  await warmHomeCache();

  // 3) 同 origin 两 peer 切换 + 目标离线：切换到离线 WORK 后不得残留 HOME 会话（首屏与超 15 秒宽限后均不出现）。
  peerStates.peer_work.mode = 'offline';
  peerStates.peer_work.sessionsHits = 0;
  await switchToPeerInSettings('WORK');
  await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
  await waitForHits('peer_work', 1);
  assert.deepEqual(await listSessionIds(), [], '切换到离线同源 WORK 后不得显示 HOME 会话');
  await page.waitForFunction(() => (document.querySelector('#page-sessions .sessions-banner-text')?.textContent || '').includes('自动重试'), null, { timeout: 25000 });
  assert.deepEqual(await listSessionIds(), [], '离线超 15 秒宽限后仍不得显示 HOME 会话');
  assert.doesNotMatch(await readBannerText(), /上次的列表|显示的是/);
  assert.equal(await page.evaluate(() => document.getElementById('keepalive-banner')?.hidden !== false), true);

  // 切回 HOME 再次预热缓存。
  await switchToPeerInSettings('HOME');
  await warmHomeCache();

  // 4) 同 origin 两 peer 切换 + 目标慢响应：WORK 返回前顶栏已是 WORK，列表不得出现 HOME 会话。
  peerStates.peer_work.mode = 'online';
  peerStates.peer_work.sessionsHits = 0;
  peerStates.peer_work.sessionsGate = defer();
  await switchToPeerInSettings('WORK');
  await page.waitForFunction(() => (document.getElementById('console-indicator')?.textContent || '').includes('WORK'), null, { timeout: 15000 });
  await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
  await waitForHits('peer_work', 1);
  assert.deepEqual(await listSessionIds(), [], '切换到慢响应同源 WORK 时返回前不得显示 HOME 会话');
  assert.doesNotMatch(await readBannerText(), /上次的列表/);
  peerStates.peer_work.sessionsGate.resolve();
  peerStates.peer_work.sessionsGate = null;
  await page.waitForFunction(() => Boolean(document.querySelector('#page-sessions .sessions-item[data-session-id="sess-work"]')), null, { timeout: 15000 });
  assert.deepEqual(await listSessionIds(), ['sess-work']);
  assert.deepEqual(pageErrors, []);
});

test('peer-isolation-layout 静态布局签名与 HEAD 基线保持一致', () => {
  const layoutFiles = [
    'mobile/app/www/app.mjs',
    'mobile/app/www/pages/notify.mjs',
    'mobile/app/www/pages/settings.mjs',
    'mobile/app/www/shell.mjs',
  ];
  const signature = text => JSON.stringify([
    ...(text.match(/<\/?[a-z][^<>]*>/gi) || []),
    ...(text.match(/\.(?:innerHTML|outerHTML|className|classList|style|hidden)\b[^;\n]*/g) || []),
    ...(text.match(/\b(?:el|createElement)\s*\([^;\n]*/g) || []),
  ]);
  for (const file of layoutFiles) {
    const baseText = execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-pager', 'show', `HEAD:${file}`], { cwd: REPO_ROOT, encoding: 'utf8' });
    const currentText = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.equal(signature(currentText), signature(baseText), `${file} 静态布局签名不得漂移`);
  }
});
