// 推送装配回归：2026-12-01 前 withPush 只在测试里出现，生产从未接线，
// 导致四类事件（待办/节点完成/整链完成/会话回复）在真机上全部收不到华为推送。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleNotifier } from '../src/notifier.mjs';

const openCard = { id: 42, state: 'open', title: '测试待办', createdAt: '2026-12-01T00:00:00.000Z' };

test('生产装配：事件通知同时进入 server.pushDispatcher（withPush 已接线）', async () => {
  const pushed = [];
  const server = {
    listSessions: () => [],
    pushDispatcher: { enabled: true, dispatch: async d => { pushed.push(d.key); return ['dev1']; } },
  };
  const noted = [];
  const cards = [];
  const notifier = createConsoleNotifier({
    config: {}, server, routing: null,
    fetchState: async () => ({ cards }),
    notify: d => noted.push(d.key),
    setTimer: () => 0, clearTimer: () => {},
  });
  await notifier.poll(); // 首轮种子不通知
  cards.push(openCard);
  await notifier.poll();
  assert.equal(noted.length, 1);
  assert.deepEqual(pushed, noted); // 同一条通知描述也分发给推送
});

test('生产装配：分发器缺失或停用时原通知照常，不触发推送', async () => {
  for (const pushDispatcher of [undefined, { enabled: false, dispatch: async () => assert.fail('停用不应分发') }]) {
    const noted = [];
    const cards = [];
    const notifier = createConsoleNotifier({
      config: {}, server: { listSessions: () => [], pushDispatcher }, routing: null,
      fetchState: async () => ({ cards }),
      notify: d => noted.push(d.key),
      setTimer: () => 0, clearTimer: () => {},
    });
    await notifier.poll();
    cards.push(openCard);
    await notifier.poll();
    assert.equal(noted.length, 1);
  }
});
