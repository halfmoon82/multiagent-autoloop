// #520/#465 通知链路落盘回归：轮询摘要、发送尝试、推送投递结果各一行结构化 JSON；
// 中台断线有可查信号（ok:false + 连续次数），恢复后归零；日志不含凭据或 token。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CardNotifier } from '../src/notifier.mjs';
import { createPushDispatcher } from '../src/push-dispatch.mjs';

const readLines = file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const logFile = root => path.join(root, 'logs', 'notifications.jsonl');

function makeNotifier(root, overrides = {}) {
  return new CardNotifier({
    config: { root },
    fetchState: async () => ({ cards: [] }),
    fetchSessions: async () => [],
    fetchNodeEvents: async () => [],
    notify: () => {},
    setTimer: () => null,
    clearTimer: () => {},
    routing: null,
    ...overrides,
  });
}

test('轮询摘要落盘：种子轮与后续轮各一行，带待办数/角标/会话数', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'notify-log-poll-'));
  let cards = [];
  const notifier = makeNotifier(root, { fetchState: async () => ({ cards }) });
  await notifier.poll();
  cards = [{ id: 'c1', title: '示例待办', state: 'open' }];
  await notifier.poll();
  const polls = readLines(logFile(root)).filter(line => line.type === 'poll');
  assert.equal(polls.length, 2);
  assert.equal(polls[0].ok, true);
  assert.equal(polls[0].seeded, true);
  assert.equal(polls[1].openCards, 1);
  assert.ok(polls.every(line => Number.isInteger(line.badge)));
});

test('发送尝试落盘：新卡产生一行 notification，含 kind/key/角标与当时待办快照；通知抛错标 error', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'notify-log-send-'));
  let cards = [];
  const sent = [];
  const notifier = makeNotifier(root, { fetchState: async () => ({ cards }), notify: d => sent.push(d) });
  await notifier.poll();
  cards = [{ id: 'c9', title: '要我拍板', state: 'open' }];
  await notifier.poll();
  const notes = readLines(logFile(root)).filter(line => line.type === 'notification');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, 'todo');
  assert.match(String(notes[0].key), /c9/);
  assert.equal(notes[0].result, 'sent');
  assert.equal(notes[0].badgeCount, 1);
  assert.deepEqual(notes[0].openCards.map(c => c.id), ['c9']);

  let failingCards = [];
  const failing = makeNotifier(root, {
    fetchState: async () => ({ cards: failingCards }),
    notify: () => { throw new Error('desktop notify unavailable'); },
  });
  await failing.poll();
  failingCards = [{ id: 'c10', title: '另一张', state: 'open' }];
  await failing.poll();
  const errored = readLines(logFile(root)).filter(line => line.type === 'notification' && line.result === 'error');
  assert.ok(errored.length >= 1);
  assert.match(errored.at(-1).error, /desktop notify unavailable/);
});

test('中台断线落盘连续次数，恢复后新一轮 ok:true 归零（静默死亡可追溯）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'notify-log-down-'));
  let down = true;
  const notifier = makeNotifier(root, {
    fetchState: async () => { if (down) throw new Error('connect ECONNREFUSED 127.0.0.1:50494'); return { cards: [] }; },
  });
  await notifier.poll();
  await notifier.poll();
  down = false;
  await notifier.poll();
  const polls = readLines(logFile(root)).filter(line => line.type === 'poll');
  assert.equal(polls.length, 3);
  assert.equal(polls[0].ok, false);
  assert.equal(polls[0].consecutive, 1);
  assert.equal(polls[1].consecutive, 2);
  assert.match(polls[1].error, /ECONNREFUSED/);
  assert.equal(polls[2].ok, true);
});

test('推送投递结果落盘：成功/失败各一条结构化记录，不含 token 或凭据', async () => {
  const logs = [];
  const huawei = { clientId: 'id', clientSecret: 'client-secret-value', tokenUrl: 'https://auth.example/token', apiBase: 'https://push.example', appId: 'app' };
  const dispatcher = createPushDispatcher({
    huawei,
    listTargets: () => [
      { id: 'dev-a', pushToken: 'device-token-a', origin: 'https://console.example' },
      { id: 'dev-b', pushToken: 'rejected-token', origin: 'https://console.example' },
    ],
    fetchImpl: async (url, init) => {
      if (String(url).includes('/token')) return { status: 200, json: async () => ({ access_token: 'access-token-x', expires_in: 3600 }) };
      const body = JSON.parse(init.body);
      if (body.message.token[0] === 'rejected-token') return { status: 200, json: async () => ({ code: '80100000', msg: 'invalid token' }) };
      return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
    },
    log: record => logs.push(record),
  });
  await dispatcher.dispatch({ kind: 'todo', key: 'card:c1', title: 't', body: 'b', badgeCount: 1 });
  const pushes = logs.filter(record => record && record.type === 'push');
  assert.equal(pushes.length, 2);
  const byDevice = Object.fromEntries(pushes.map(record => [record.deviceId, record]));
  assert.equal(byDevice['dev-a'].ok, true);
  assert.equal(byDevice['dev-b'].ok, false);
  assert.ok(byDevice['dev-b'].reason);
  const text = JSON.stringify(logs);
  assert.ok(!text.includes('access-token-x') && !text.includes('client-secret-value') && !text.includes('rejected-token'), '日志不含凭据或设备 token');
});

test('无数据目录时不落盘也不抛错（纯逻辑调用方兼容）', async () => {
  const notifier = new CardNotifier({ config: {}, fetchState: async () => ({ cards: [] }), fetchSessions: async () => [], notify: () => {}, setTimer: () => null, clearTimer: () => {}, routing: null });
  await notifier.poll();
  assert.ok(true);
});
