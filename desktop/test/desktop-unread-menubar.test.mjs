import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTabManager } from '../src/main.mjs';
import { createUnreadStore } from '../src/unread-store.mjs';

const consoleInfo = { id: 'con_0123456789abcdef', name: '主力机', token: 'private-device-token' };
const reply = {
  kind: 'session-reply',
  route: { page: 'session', sessionId: 'sess-1', sessionType: 'scheduling', secret: 'private-device-token' },
  projectLabel: '项目 A',
  title: 'private-session-title',
  longBody: 'private-message-body',
  targetUrl: 'https://example.invalid/?deviceToken=private-device-token',
};

test('未读按会话合并，按点击水位扣减，重启后仅保留白名单字段', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nomoto-unread-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'unread-notifications.json');
  const store = createUnreadStore({ filePath });
  const first = store.add(consoleInfo, reply);
  const second = store.add(consoleInfo, reply);
  assert.equal(first.mergeKey, second.mergeKey);
  assert.equal(second.count, 2);
  assert.ok(second.seq > first.seq);
  store.add(consoleInfo, reply);
  store.clearUpTo(second.mergeKey, { upToSeq: second.seq });
  assert.equal(store.list()[0].count, 1);
  assert.equal(statSync(filePath).mode & 0o777, 0o600);
  const bytes = readFileSync(filePath, 'utf8');
  assert.doesNotMatch(bytes, /private-|targetUrl/);
  assert.deepEqual(Object.keys(JSON.parse(bytes)[0]).sort(), [
    'consoleId', 'consoleName', 'count', 'firstAt', 'kind', 'mergeKey',
    'projectLabel', 'route', 'seq', 'targetLabel', 'updatedAt',
  ]);
  const reopened = createUnreadStore({ filePath });
  assert.deepEqual(reopened.list(), store.list());
  reopened.clearAll();
  const fresh = reopened.add(consoleInfo, reply);
  reopened.clearUpTo(fresh.mergeKey, { upToSeq: second.seq });
  assert.equal(reopened.list()[0].count, 1, '迟到的旧回执不得消掉重新出现的未读');
});

test('加载失败和定位超时发出离线提示，超时后的加载事件不再派发旧路由', async () => {
  const notices = [];
  let executed = 0;
  class View {
    constructor() {
      this.events = new Map();
      this.webContents = {
        loadURL: () => new Promise(() => {}),
        getURL: () => 'nomoto://console/',
        on: (event, handler) => this.events.set(event, handler),
        executeJavaScript: () => { executed += 1; return { located: true }; },
      };
    }
  }
  const tabs = createTabManager({
    bindingStore: {
      isBound: () => true,
      hasAnyBinding: () => true,
      getConsole: () => ({ ...consoleInfo, origin: 'https://example.invalid' }),
    },
    electron: { WebContentsView: View, session: { fromPartition: () => ({}) } },
    onRouteNotice: notice => { if (notice) notices.push(notice.code); },
    routeTimeoutMs: 25,
  });
  const failed = tabs.dispatchNotificationRoute(consoleInfo.id, reply);
  tabs.getTab(consoleInfo.id).view.events.get('did-fail-load')(null, -105, 'failed', '', true);
  assert.equal(await failed, false);
  assert.equal(await tabs.dispatchNotificationRoute(consoleInfo.id, reply), false);
  tabs.getTab(consoleInfo.id).view.events.get('did-finish-load')();
  assert.equal(executed, 0);
  assert.deepEqual(notices, ['CONSOLE_OFFLINE', 'CONSOLE_OFFLINE']);
});
