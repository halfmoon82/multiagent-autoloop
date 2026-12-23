import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleRegistry, CONSOLES_KEY, CURRENT_CONSOLE_KEY } from '../mobile/app/www/shell.mjs';
import { renderConsoleList } from '../mobile/app/www/pages/settings.mjs';
import { consoleIdForPeer } from '../mobile/src/features/vpn-bind/index.mjs';
import { createPushRegistration } from '../mobile/src/features/push-registration/registration.mjs';
import { parsePushRoute, resolvePushRoute, stashPushRoute, takeStashedPushRoute } from '../mobile/src/features/push-registration/routing.mjs';
import { createPushDispatcher } from '../src/push-dispatch.mjs';
import { buildNodeDoneNotification } from '../mobile/src/features/notifications/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
